
const SUPABASE_URL = "https://puvcdbknkmhsgpvegoez.supabase.co";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Access-Control-Allow-Origin": "https://sanda-boys-app.pages.dev",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-cron-secret",
      "Access-Control-Allow-Methods": "POST, OPTIONS"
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

  const text = await response.text();
  let data = {};

  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { message: text };
  }

  if (!response.ok) {
    throw new Error(
      data.message || data.msg || data.error_description ||
      data.error || `Supabase error ${response.status}`
    );
  }

  return data;
}

async function getUsers(secret) {
  const result = await api(
    "/auth/v1/admin/users?page=1&per_page=1000",
    secret
  );
  return result.users || [];
}

function isBanned(user) {
  return !!user.banned_until &&
    new Date(user.banned_until).getTime() > Date.now();
}

async function getHouseholdPlayers(secret, householdId) {
  const links = await api(
    `/rest/v1/player_households?household_id=eq.${encodeURIComponent(householdId)}&select=player_id`,
    secret
  );

  if (!links.length) return [];

  const ids = links.map(x => x.player_id);

  return await api(
    `/rest/v1/players?id=in.(${ids.join(",")})&select=id,jersey_number,cohort,is_active,full_name`,
    secret
  );
}

async function getHouseholdId(secret, jersey) {
  const players = await api(
    `/rest/v1/players?jersey_number=eq.${encodeURIComponent(jersey)}&is_active=eq.true&select=id`,
    secret
  );

  if (!players.length) {
    throw new Error(`背番号${jersey}の選手が見つかりません`);
  }

  const links = await api(
    `/rest/v1/player_households?player_id=eq.${players[0].id}&select=household_id`,
    secret
  );

  if (!links.length) {
    throw new Error(`背番号${jersey}の世帯情報がありません`);
  }

  return links[0].household_id;
}

async function createHouseholdAccount(secret, householdId, password) {
  const players = await getHouseholdPlayers(secret, householdId);
  const activePlayers = players.filter(p => p.is_active !== false);

  if (!activePlayers.length) {
    return { status: "skipped", reason: "現役選手がいません" };
  }

  const loginIds = activePlayers.map(p =>
    `sanda.${String(p.jersey_number)}`
  );

  const profiles = await api(
    `/rest/v1/profiles?household_id=eq.${encodeURIComponent(householdId)}&select=user_id`,
    secret
  );

  if (profiles.length) {
    return {
      status: "skipped",
      login_ids: loginIds,
      reason: "既存アカウントあり"
    };
  }

  const email = `household-${householdId}@example.com`;

  const created = await api(
    "/auth/v1/admin/users",
    secret,
    {
      method: "POST",
      body: JSON.stringify({
        email,
        password,
        email_confirm: true,
        user_metadata: { login_ids: loginIds }
      })
    }
  );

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
    await api(
      `/auth/v1/admin/users/${created.id}`,
      secret,
      { method: "DELETE" }
    );
    throw e;
  }

  return {
    status: "created",
    login_ids: loginIds
  };
}

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "https://sanda-boys-app.pages.dev",
        "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-cron-secret",
        "Access-Control-Allow-Methods": "POST, OPTIONS"
      }
    });
  }

  if (request.method !== "POST") {
    return json({ error: "POSTで送信してください" }, 405);
  }

  const secret = env.SUPABASE_SECRET_KEY;
  const publishable = env.SUPABASE_PUBLISHABLE_KEY;

  if (!secret || !publishable) {
    return json({ error: "サーバー設定が不足しています" }, 500);
  }

  try {
    const body = await request.json();
    const action = body.action;

    if (action === "resolve") {
      const loginId = String(body.loginId || "").trim().toLowerCase();

      if (!/^sanda\.\d{1,3}$/.test(loginId)) {
        return json({ error: "ログインIDを確認してください" }, 400);
      }

      const users = await getUsers(secret);
      const found = users.find(u =>
        (u.user_metadata?.login_ids || []).includes(loginId) &&
        !isBanned(u)
      );

      if (!found) {
        return json({ error: "アカウントが見つからないか停止中です" }, 404);
      }

      return json({ email: found.email });
    }

    const authHeader = request.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");

    if (!token) {
      return json({ error: "ログインが必要です" }, 401);
    }

    const currentResponse = await fetch(
      `${SUPABASE_URL}/auth/v1/user`,
      {
        headers: {
          apikey: publishable,
          Authorization: `Bearer ${token}`
        }
      }
    );

    if (!currentResponse.ok) {
      return json({ error: "ログインを確認できません" }, 401);
    }

    const current = await currentResponse.json();

    const profiles = await api(
      `/rest/v1/profiles?user_id=eq.${encodeURIComponent(current.id)}&select=is_admin`,
      secret
    );

    if (!profiles?.[0]?.is_admin) {
      return json({ error: "管理者権限がありません" }, 403);
    }

    if (action === "list") {
      const users = await getUsers(secret);
      const allProfiles = await api(
        "/rest/v1/profiles?select=user_id,household_id",
        secret
      );

      const profileMap = new Map(
        allProfiles.map(p => [p.user_id, p])
      );

      const accounts = [];

      for (const u of users) {
        const ids = u.user_metadata?.login_ids || [];
        if (!ids.length) continue;

        const p = profileMap.get(u.id);

        accounts.push({
          user_id: u.id,
          login_ids: ids,
          active: !isBanned(u),
          household_id: p?.household_id || null
        });
      }

      return json({ accounts });
    }

    if (action === "create") {
      const jersey = String(body.jersey || "").trim();
      const password = String(body.password || "");

      if (!/^\d{1,3}$/.test(jersey)) {
        return json({ error: "背番号を確認してください" }, 400);
      }

      if (password.length < 8) {
        return json({ error: "共通パスワードは8文字以上にしてください" }, 400);
      }

      const householdId = await getHouseholdId(secret, jersey);
      const players = await getHouseholdPlayers(secret, householdId);
      const loginIds = players
        .filter(p => p.is_active !== false)
        .map(p => `sanda.${String(p.jersey_number)}`);

      const existing = await api(
        `/rest/v1/profiles?household_id=eq.${encodeURIComponent(householdId)}&select=user_id`,
        secret
      );

      if (existing.length) {
        const users = await getUsers(secret);
        const existingUser = users.find(u => u.id === existing[0].user_id);

        if (!existingUser) {
          throw new Error("既存アカウントを確認できません");
        }

        await api(`/auth/v1/admin/users/${existingUser.id}`, secret, {
          method: "PUT",
          body: JSON.stringify({
            password,
            ban_duration: "none",
            user_metadata: { login_ids: loginIds }
          })
        });

        return json({ success: true, updated: true, login_ids: loginIds });
      }

      const result = await createHouseholdAccount(
        secret, householdId, password
      );

      return json({
        success: true,
        login_ids: result.login_ids || loginIds
      });
    }

    if (action === "bulk_create") {
      const password = String(body.password || "");
      const offset = Math.max(0, Number(body.offset) || 0);

      if (password.length < 8) {
        return json({ error: "共通パスワードは8文字以上にしてください" }, 400);
      }

      const activePlayers = await api(
        "/rest/v1/players?is_active=eq.true&select=id,jersey_number,cohort",
        secret
      );

      const allLinks = await api(
        "/rest/v1/player_households?select=player_id,household_id",
        secret
      );

      const linkMap = new Map(
        allLinks.map(x => [x.player_id, x.household_id])
      );

      const householdIds = [...new Set(
        activePlayers
          .map(p => linkMap.get(p.id))
          .filter(Boolean)
      )];

      const householdId = householdIds[offset];

      if (!householdId) {
        return json({
          success: true,
          done: true,
          nextOffset: offset,
          total: householdIds.length,
          created: 0,
          skipped: 0,
          failed: 0,
          results: []
        });
      }

      let result;

      try {
        result = {
          household_id: householdId,
          ...await createHouseholdAccount(secret, householdId, password)
        };
      } catch (e) {
        result = {
          household_id: householdId,
          status: "error",
          reason: String(e.message || e)
        };
      }

      return json({
        success: true,
        done: offset + 1 >= householdIds.length,
        nextOffset: offset + 1,
        total: householdIds.length,
        created: result.status === "created" ? 1 : 0,
        skipped: result.status === "skipped" ? 1 : 0,
        failed: result.status === "error" ? 1 : 0,
        results: [result]
      });
    }

    if (action === "disable" || action === "enable") {
      const userId = String(body.userId || "");

      if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        return json({ error: "アカウント情報が不正です" }, 400);
      }

      const targetProfile = await api(
        `/rest/v1/profiles?user_id=eq.${userId}&select=user_id,household_id,is_admin`,
        secret
      );

      if (
        !targetProfile.length ||
        !targetProfile[0].household_id ||
        targetProfile[0].is_admin
      ) {
        return json({ error: "停止・再開できないアカウントです" }, 400);
      }

      await api(`/auth/v1/admin/users/${userId}`, secret, {
        method: "PUT",
        body: JSON.stringify({
          ban_duration: action === "disable" ? "876000h" : "none"
        })
      });

      return json({ success: true });
    }

    return json({ error: "操作が指定されていません" }, 400);

  } catch (error) {
    return json({
      error: error.message || "処理に失敗しました"
    }, 500);
  }
}
