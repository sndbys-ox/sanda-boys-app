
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

async function getHouseholdId(secret, cohort, jersey) {
  const players = await api(
    `/rest/v1/players?cohort=eq.${encodeURIComponent(cohort)}&jersey_number=eq.${encodeURIComponent(jersey)}&is_active=eq.true&select=id`,
    secret
  );

  if (!players.length) {
    throw new Error(`${cohort}期・背番号${jersey}の選手が見つかりません`);
  }

  const links = await api(
    `/rest/v1/player_households?player_id=eq.${players[0].id}&select=household_id`,
    secret
  );

  if (!links.length) {
    throw new Error("選手の世帯情報がありません");
  }

  return links[0].household_id;
}

/* 背番号の重複ルール */
async function checkJerseyDuplicate(secret, cohort, jersey) {
  const players = await api(
    `/rest/v1/players?jersey_number=eq.${encodeURIComponent(jersey)}&is_active=eq.true&select=id,cohort`,
    secret
  );

  const conflict = players.some(p => {
    const c = Number(p.cohort);

    if (Number(cohort) === 19) {
      return [17, 18, 19].includes(c);
    }

    return [16, 17, 18].includes(c);
  });

  if (conflict) {
    throw new Error(
      `背番号${jersey}は重複できません。現役選手の背番号を確認してください。`
    );
  }
}

/* ログインIDの重複確認 */
async function checkLoginIdAvailable(secret, jersey, allowedUserId = null) {
  const loginId = `sanda.${String(jersey)}`;
  const users = await getUsers(secret);

  const conflict = users.find(u =>
    u.id !== allowedUserId &&
    (u.user_metadata?.login_ids || []).includes(loginId)
  );

  if (conflict) {
    throw new Error(
      `ログインID ${loginId} は別の世帯で使用されています。`
    );
  }
}

async function syncHouseholdAccount(secret, householdId) {
  const profiles = await api(
    `/rest/v1/profiles?household_id=eq.${encodeURIComponent(householdId)}&select=user_id`,
    secret
  );

  if (!profiles.length) return;

  const users = await getUsers(secret);
  const authUser = users.find(u => u.id === profiles[0].user_id);

  if (!authUser) return;

  const players = await getHouseholdPlayers(secret, householdId);
  const activePlayers = players.filter(p => p.is_active !== false);
  const loginIds = activePlayers.map(p =>
    `sanda.${String(p.jersey_number)}`
  );

  await api(`/auth/v1/admin/users/${authUser.id}`, secret, {
    method: "PUT",
    body: JSON.stringify({
      user_metadata: {
        ...(authUser.user_metadata || {}),
        login_ids: [...new Set(loginIds)]
      },
      ...(activePlayers.length ? { ban_duration: "none" } : {
        ban_duration: "876000h"
      })
    })
  });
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

  for (const p of activePlayers) {
    await checkLoginIdAvailable(secret, p.jersey_number);
  }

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

  return { status: "created", login_ids: loginIds };
}

async function nextFamilyCode(secret) {
  const rows = await api(
    "/rest/v1/households?select=family_code",
    secret
  );

  let max = 0;

  for (const row of rows) {
    const match = String(row.family_code || "").match(/^SANDA(\d+)$/);
    if (match) max = Math.max(max, Number(match[1]));
  }

  const next = max + 1;

  if (next > 999) {
    throw new Error("世帯コードの上限に達しました");
  }

  return `SANDA${String(next).padStart(2, "0")}`;
}

async function createNewHousehold(secret, cohort, jersey, fullName, password) {
  let householdId = null;
  let playerId = null;
  let authUserId = null;

  try {
    await checkLoginIdAvailable(secret, jersey);

    const familyCode = await nextFamilyCode(secret);

    const household = await api("/rest/v1/households", secret, {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({ family_code: familyCode })
    });

    householdId = household?.[0]?.id;
    if (!householdId) throw new Error("世帯を作成できませんでした");

    const player = await api("/rest/v1/players", secret, {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        cohort,
        jersey_number: jersey,
        full_name: fullName,
        is_active: true
      })
    });

    playerId = player?.[0]?.id;
    if (!playerId) throw new Error("選手を作成できませんでした");

    await api("/rest/v1/player_households", secret, {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        player_id: playerId,
        household_id: householdId
      })
    });

    const created = await api("/auth/v1/admin/users", secret, {
      method: "POST",
      body: JSON.stringify({
        email: `household-${householdId}@example.com`,
        password,
        email_confirm: true,
        user_metadata: {
          login_ids: [`sanda.${jersey}`]
        }
      })
    });

    authUserId = created.id;

    await api("/rest/v1/profiles", secret, {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        user_id: authUserId,
        household_id: householdId,
        is_admin: false
      })
    });

    return {
      status: "created",
      household_id: householdId,
      family_code: familyCode,
      login_ids: [`sanda.${jersey}`]
    };

  } catch (e) {
    if (authUserId) {
      try {
        await api(`/auth/v1/admin/users/${authUserId}`, secret, {
          method: "DELETE"
        });
      } catch {}
    }

    if (playerId) {
      try {
        await api(
          `/rest/v1/player_households?player_id=eq.${playerId}`,
          secret,
          { method: "DELETE" }
        );
      } catch {}

      try {
        await api(`/rest/v1/players?id=eq.${playerId}`, secret, {
          method: "DELETE"
        });
      } catch {}
    }

    if (householdId) {
      try {
        await api(`/rest/v1/households?id=eq.${householdId}`, secret, {
          method: "DELETE"
        });
      } catch {}
    }

    throw e;
  }
}

async function addSibling(secret, cohort, jersey, fullName, siblingPlayerId) {
  const siblings = await api(
    `/rest/v1/players?id=eq.${encodeURIComponent(siblingPlayerId)}&is_active=eq.true&select=id,cohort,jersey_number`,
    secret
  );

  if (!siblings.length) {
    throw new Error("追加先の兄弟姉妹が見つかりません");
  }

  const siblingLinks = await api(
    `/rest/v1/player_households?player_id=eq.${encodeURIComponent(siblingPlayerId)}&select=household_id`,
    secret
  );

  if (!siblingLinks.length) {
    throw new Error("兄弟姉妹の世帯情報がありません");
  }

  const householdId = siblingLinks[0].household_id;

  const profiles = await api(
    `/rest/v1/profiles?household_id=eq.${encodeURIComponent(householdId)}&select=user_id`,
    secret
  );

  if (!profiles.length) {
    throw new Error("この世帯の保護者アカウントがありません");
  }

  const users = await getUsers(secret);
  const existingUser = users.find(u => u.id === profiles[0].user_id);

  if (!existingUser) {
    throw new Error("既存の保護者アカウントを確認できません");
  }

  await checkLoginIdAvailable(secret, jersey, existingUser.id);

  const player = await api("/rest/v1/players", secret, {
    method: "POST",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      cohort,
      jersey_number: jersey,
      full_name: fullName,
      is_active: true
    })
  });

  const playerId = player?.[0]?.id;
  if (!playerId) throw new Error("新しい選手を作成できませんでした");

  try {
    await api("/rest/v1/player_households", secret, {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        player_id: playerId,
        household_id: householdId
      })
    });

    await syncHouseholdAccount(secret, householdId);

    return {
      status: "added",
      household_id: householdId,
      login_ids: (await getUsers(secret))
        .find(u => u.id === existingUser.id)?.user_metadata?.login_ids || []
    };

  } catch (e) {
    try {
      await api(
        `/rest/v1/player_households?player_id=eq.${playerId}`,
        secret,
        { method: "DELETE" }
      );
    } catch {}

    try {
      await api(`/rest/v1/players?id=eq.${playerId}`, secret, {
        method: "DELETE"
      });
    } catch {}

    throw e;
  }
}

/* 16期卒団処理 */
async function retireSixteenth(secret) {
  const today = new Date(Date.now() + 9 * 60 * 60 * 1000)
    .toISOString().slice(0, 10);

  if (today < "2027-01-01") return { retired: false };

  const oldPlayers = await api(
    "/rest/v1/players?cohort=eq.16&is_active=eq.true&select=id",
    secret
  );

  if (!oldPlayers.length) return { retired: true, households_checked: 0 };

  await api(
    "/rest/v1/players?cohort=eq.16&is_active=eq.true",
    secret,
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ is_active: false })
    }
  );

  const links = await api(
    "/rest/v1/player_households?select=player_id,household_id",
    secret
  );

  const oldIds = new Set(oldPlayers.map(p => p.id));
  const householdIds = [...new Set(
    links.filter(x => oldIds.has(x.player_id)).map(x => x.household_id)
  )];

  for (const householdId of householdIds) {
    await syncHouseholdAccount(secret, householdId);
  }

  return { retired: true, households_checked: householdIds.length };
}

/* 選手一覧：選手ごとにログインIDと状態を返す */
async function listPlayersAndAccounts(secret) {
  const [players, links, profiles, users] = await Promise.all([
    api(
      "/rest/v1/players?select=id,cohort,jersey_number,full_name,is_active",
      secret
    ),
    api(
      "/rest/v1/player_households?select=player_id,household_id",
      secret
    ),
    api(
      "/rest/v1/profiles?select=user_id,household_id,is_admin",
      secret
    ),
    getUsers(secret)
  ]);

  const linkMap = new Map(links.map(x => [x.player_id, x.household_id]));
  const profileMap = new Map(profiles.map(x => [x.household_id, x]));
  const userMap = new Map(users.map(x => [x.id, x]));

  const rows = players.map(p => {
    const householdId = linkMap.get(p.id) || null;
    const profile = householdId ? profileMap.get(householdId) : null;
    const account = profile ? userMap.get(profile.user_id) : null;

    return {
      player_id: p.id,
      cohort: p.cohort,
      jersey_number: p.jersey_number,
      full_name: p.full_name,
      player_active: p.is_active !== false,
      household_id: householdId,
      user_id: account?.id || null,
      login_id: `sanda.${String(p.jersey_number)}`,
      account_active: account ? !isBanned(account) : false,
      account_exists: !!account,
      is_admin: !!profile?.is_admin
    };
  });

  rows.sort((a, b) =>
    Number(a.cohort) - Number(b.cohort) ||
    Number(a.jersey_number) - Number(b.jersey_number)
  );

  return rows;
}

/* 選手削除：履歴を残して非アクティブ化 */
async function deactivatePlayer(secret, playerId) {
  const found = await api(
    `/rest/v1/players?id=eq.${encodeURIComponent(playerId)}&select=id,cohort,jersey_number,is_active`,
    secret
  );

  if (!found.length) throw new Error("選手が見つかりません");

  if (found[0].is_active === false) {
    throw new Error("この選手はすでに削除されています");
  }

  const links = await api(
    `/rest/v1/player_households?player_id=eq.${encodeURIComponent(playerId)}&select=household_id`,
    secret
  );

  await api(
    `/rest/v1/players?id=eq.${encodeURIComponent(playerId)}`,
    secret,
    {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ is_active: false })
    }
  );

  if (links.length) {
    await syncHouseholdAccount(secret, links[0].household_id);
  }

  return { success: true };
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

    if (!token) return json({ error: "ログインが必要です" }, 401);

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

    if (action === "retire_16") {
      return json({
        success: true,
        ...(await retireSixteenth(secret))
      });
    }

    if (action === "list") {
      const rows = await listPlayersAndAccounts(secret);
      return json({ players: rows });
    }

    if (action === "delete_player") {
      const playerId = String(body.playerId || "");

      if (!/^[0-9a-f-]{36}$/i.test(playerId)) {
        return json({ error: "選手情報が不正です" }, 400);
      }

      return json(await deactivatePlayer(secret, playerId));
    }

    if (action === "new_recruit") {
      const cohort = Number(body.cohort);
      const jersey = Number(body.jersey);
      const fullName = String(body.fullName || "").trim();
      const siblingPlayerId = String(body.siblingPlayerId || "");
      const password = String(body.password || "");

      if (![16, 17, 18, 19].includes(cohort)) {
        return json({ error: "登録できる期を確認してください（16・17・18・19期）" }, 400);
      }

      if (!Number.isInteger(jersey) || jersey < 0 || jersey > 99) {
        return json({ error: "背番号は0〜99で入力してください" }, 400);
      }

      if (!fullName) return json({ error: "選手名を入力してください" }, 400);

      await checkJerseyDuplicate(secret, cohort, jersey);

      if (siblingPlayerId) {
        const result = await addSibling(
          secret, cohort, jersey, fullName, siblingPlayerId
        );
        return json({ success: true, ...result });
      }

      if (password.length < 8) {
        return json({ error: "新しい世帯のパスワードは8文字以上にしてください" }, 400);
      }

      const result = await createNewHousehold(
        secret, cohort, jersey, fullName, password
      );

      return json({ success: true, ...result });
    }

    if (action === "create") {
      const cohort = Number(body.cohort);
      const jersey = String(body.jersey || "").trim();
      const password = String(body.password || "");

      if (![16, 17, 18, 19].includes(cohort) || !/^\d{1,2}$/.test(jersey)) {
        return json({ error: "期と背番号を確認してください" }, 400);
      }

      if (password.length < 8) {
        return json({ error: "共通パスワードは8文字以上にしてください" }, 400);
      }

      const householdId = await getHouseholdId(secret, cohort, jersey);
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

        if (!existingUser) throw new Error("既存アカウントを確認できません");

        await api(`/auth/v1/admin/users/${existingUser.id}`, secret, {
          method: "PUT",
          body: JSON.stringify({
            password,
            ban_duration: "none",
            user_metadata: {
              ...(existingUser.user_metadata || {}),
              login_ids: loginIds
            }
          })
        });

        return json({ success: true, updated: true, login_ids: loginIds });
      }

      const result = await createHouseholdAccount(secret, householdId, password);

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

      const linkMap = new Map(allLinks.map(x => [x.player_id, x.household_id]));

      const householdIds = [...new Set(
        activePlayers.map(p => linkMap.get(p.id)).filter(Boolean)
      )];

      const householdId = householdIds[offset];

      if (!householdId) {
        return json({
          success: true, done: true, nextOffset: offset,
          total: householdIds.length, created: 0, skipped: 0,
          failed: 0, results: []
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
    return json({ error: error.message || "処理に失敗しました" }, 500);
  }
}
