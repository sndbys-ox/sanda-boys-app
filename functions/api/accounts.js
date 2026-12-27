
const SUPABASE_URL = "https://puvcdbknkmhsgpvegoez.supabase.co";

const SHARED_COACH_LOGIN_ID = "sandaboys.2009";
const SHARED_COACH_EMAIL = "coach-shared@sandaboys.example.com";
const SHARED_COACH_NAME = "指導者共通";

// 管理者アカウント。絶対に停止対象にしない
const ADMIN_EMAIL = "sandaboys.ox@gmail.com";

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

/* ---------------------------------
   管理者アカウント保護
--------------------------------- */

async function isProtectedAdminAccount(secret, user) {
  if (!user) return false;

  if (
    String(user.email || "").toLowerCase() ===
    ADMIN_EMAIL.toLowerCase()
  ) {
    return true;
  }

  const profiles = await api(
    `/rest/v1/profiles?user_id=eq.${encodeURIComponent(user.id)}&select=is_admin,household_id`,
    secret
  );

  return profiles.some(profile => profile.is_admin === true);
}

/* ---------------------------------
   過去の個別指導者アカウント判定
--------------------------------- */

async function isLegacyCoachLogin(secret, loginId, user) {
  if (!user) return false;

  if (
    loginId === SHARED_COACH_LOGIN_ID ||
    String(user.email || "").toLowerCase() ===
      SHARED_COACH_EMAIL.toLowerCase()
  ) {
    return false;
  }

  if (await isProtectedAdminAccount(secret, user)) {
    return false;
  }

  const profiles = await api(
    `/rest/v1/profiles?user_id=eq.${encodeURIComponent(user.id)}&select=user_id,household_id,is_admin`,
    secret
  );

  if (
    profiles.some(profile =>
      profile.is_admin === true || !!profile.household_id
    )
  ) {
    return false;
  }

  const byLoginId = await api(
    `/rest/v1/coaches?login_id=eq.${encodeURIComponent(loginId)}&select=id,user_id`,
    secret
  );

  if (byLoginId.length) {
    return true;
  }

  const byUserId = await api(
    `/rest/v1/coaches?user_id=eq.${encodeURIComponent(user.id)}&select=id`,
    secret
  );

  return byUserId.length > 0;
}

/* ---------------------------------
   日本時間・年度・期の自動判定

   毎年3月1日が年度切り替え日
   1月・2月は前年の年度として扱う
--------------------------------- */

function getJapanDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const values = {};
  for (const part of parts) {
    values[part.type] = part.value;
  }

  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    date: `${values.year}-${values.month}-${values.day}`
  };
}

function getSeasonRules() {
  const today = getJapanDate();

  // 3月1日から新年度。それより前は前年の年度を維持
  const seasonYear =
    today.month >= 3 ? today.year : today.year - 1;

  const incomingCohort = seasonYear - 2008;

  // 3月1日より前は、3期前をまだ引退させない
  // 3月1日以降は、3期前までを引退対象にする
  const retireThrough =
    incomingCohort - 3;

  const incomingOpen = today.month >= 3;

  // 背番号重複チェック対象
  // 新年度前：現役の3期
  // 新年度後：新年度の3期
  const duplicateCohorts = [
    incomingCohort - 2,
    incomingCohort - 1,
    incomingCohort
  ];

  // 登録可能な期
  const allowedCohorts = [
    incomingCohort - 2,
    incomingCohort - 1
  ];

  if (incomingOpen) {
    allowedCohorts.push(incomingCohort);
  }

  return {
    today,
    seasonYear,
    incomingCohort,
    retireThrough,
    duplicateCohorts,
    allowedCohorts,
    incomingOpen
  };
}

function validateRecruitCohort(cohort) {
  const rules = getSeasonRules();

  if (
    !Number.isInteger(cohort) ||
    !rules.allowedCohorts.includes(cohort)
  ) {
    throw new Error(
      `現在登録できるのは${rules.allowedCohorts.join("・")}期です。` +
      `新しい期（${rules.incomingCohort}期）の登録は3月1日からです。`
    );
  }

  return rules;
}

/* ---------------------------------
   指導者共通アカウント
--------------------------------- */

async function ensureSharedCoachAccount(secret, commonPassword) {
  if (!commonPassword || commonPassword.length < 8) {
    throw new Error(
      "指導者共通パスワードの設定を確認してください"
    );
  }

  const users = await getUsers(secret);

  let user = users.find(u =>
    String(u.email || "").toLowerCase() === SHARED_COACH_EMAIL
  );

  if (!user) {
    const created = await api(
      "/auth/v1/admin/users",
      secret,
      {
        method: "POST",
        body: JSON.stringify({
          email: SHARED_COACH_EMAIL,
          password: commonPassword,
          email_confirm: true,
          user_metadata: {
            login_ids: [SHARED_COACH_LOGIN_ID],
            account_type: "coach",
            coach_name: SHARED_COACH_NAME
          }
        })
      }
    );

    user = created;

  } else {
    await api(
      `/auth/v1/admin/users/${user.id}`,
      secret,
      {
        method: "PUT",
        body: JSON.stringify({
          password: commonPassword,
          ban_duration: "none",
          user_metadata: {
            ...(user.user_metadata || {}),
            login_ids: [
              ...new Set([
                ...((user.user_metadata?.login_ids || [])
                  .filter(id => id !== SHARED_COACH_LOGIN_ID)),
                SHARED_COACH_LOGIN_ID
              ])
            ],
            account_type: "coach",
            coach_name: SHARED_COACH_NAME
          }
        })
      }
    );
  }

  const existingByUser = await api(
    `/rest/v1/coaches?user_id=eq.${encodeURIComponent(user.id)}&select=id,user_id,login_id,is_active`,
    secret
  );

  if (existingByUser.length) {
    const coach = existingByUser[0];

    await api(
      `/rest/v1/coaches?id=eq.${encodeURIComponent(coach.id)}`,
      secret,
      {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          name: SHARED_COACH_NAME,
          login_id: SHARED_COACH_LOGIN_ID,
          is_active: true,
          sort_order: 0
        })
      }
    );

  } else {
    const existingByLogin = await api(
      `/rest/v1/coaches?login_id=eq.${encodeURIComponent(SHARED_COACH_LOGIN_ID)}&select=id,user_id`,
      secret
    );

    if (existingByLogin.length) {
      await api(
        `/rest/v1/coaches?id=eq.${encodeURIComponent(existingByLogin[0].id)}`,
        secret,
        {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            user_id: user.id,
            name: SHARED_COACH_NAME,
            is_active: true,
            sort_order: 0
          })
        }
      );

    } else {
      await api("/rest/v1/coaches", secret, {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          user_id: user.id,
          name: SHARED_COACH_NAME,
          login_id: SHARED_COACH_LOGIN_ID,
          is_active: true,
          sort_order: 0
        })
      });
    }
  }

  return {
    success: true,
    login_id: SHARED_COACH_LOGIN_ID,
    user_id: user.id
  };
}

/* ---------------------------------
   保護者・選手関連
--------------------------------- */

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

async function checkJerseyDuplicate(secret, cohort, jersey) {
  const rules = validateRecruitCohort(Number(cohort));

  const cohortList = rules.duplicateCohorts.join(",");

  const players = await api(
    `/rest/v1/players?cohort=in.(${cohortList})&jersey_number=eq.${encodeURIComponent(jersey)}&is_active=eq.true&select=id,cohort,jersey_number,full_name`,
    secret
  );

  if (players.length) {
    const existing = players[0];

    throw new Error(
      `背番号${jersey}は使用できません。` +
      `${existing.cohort}期ですでに使用されています。` +
      `（重複禁止対象：${cohortList.split(",").join("・")}期）`
    );
  }
}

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

/* ---------------------------------
   毎年の卒団処理

   3月1日より前は、その年度の引退処理をしない。
   3月1日以降は3期前までを引退扱いにする。
--------------------------------- */

async function retireExpiredCohorts(secret) {
  const rules = getSeasonRules();

  // 1月・2月は前年の年度を維持する
  // 3月1日以降に初めて新年度の引退処理を行う
  const oldPlayers = await api(
    `/rest/v1/players?cohort=lte.${rules.retireThrough}&is_active=eq.true&select=id,cohort`,
    secret
  );

  if (!oldPlayers.length) {
    return {
      retired: true,
      retired_through: rules.retireThrough,
      retired_count: 0,
      households_checked: 0,
      season_year: rules.seasonYear,
      incoming_cohort: rules.incomingCohort,
      season_started: rules.incomingOpen
    };
  }

  await api(
    `/rest/v1/players?cohort=lte.${rules.retireThrough}&is_active=eq.true`,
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

  return {
    retired: true,
    retired_through: rules.retireThrough,
    retired_count: oldPlayers.length,
    households_checked: householdIds.length,
    season_year: rules.seasonYear,
    incoming_cohort: rules.incomingCohort,
    season_started: rules.incomingOpen
  };
}

/* ---------------------------------
   保護者アカウント一覧
--------------------------------- */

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

  // テスト用の削除済み「山田太郎」だけ一覧から除外する。
  // 選手データ・世帯データ・認証アカウントは削除しない。
  const visiblePlayers = players.filter(p =>
    !(p.full_name === "山田太郎" && p.is_active === false)
  );

  const rows = visiblePlayers.map(p => {
    const householdId = linkMap.get(p.id) || null;
    const profile = householdId ? profileMap.get(householdId) : null;
    const account = profile ? userMap.get(profile.user_id) : null;

    const playerActive = p.is_active !== false;

    return {
      player_id: p.id,
      cohort: p.cohort,
      jersey_number: p.jersey_number,
      full_name: p.full_name,
      player_active: playerActive,
      household_id: householdId,
      user_id: account?.id || null,

      login_id: playerActive
        ? `sanda.${String(p.jersey_number)}`
        : "",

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

/* ---------------------------------
   指導者アカウント一覧
   個人別アカウントの新規作成・停止は廃止
--------------------------------- */

async function listCoaches(secret) {
  const [coaches, users] = await Promise.all([
    api(
      "/rest/v1/coaches?select=id,user_id,name,login_id,is_active,sort_order,created_at&order=sort_order.asc,created_at.asc",
      secret
    ),
    getUsers(secret)
  ]);

  const userMap = new Map(users.map(u => [u.id, u]));

  return coaches.map(c => {
    const user = userMap.get(c.user_id);

    return {
      id: c.id,
      user_id: c.user_id,
      name: c.name,
      login_id: c.login_id,
      is_active: c.is_active === true,
      account_active: user ? !isBanned(user) : false,
      sort_order: c.sort_order
    };
  });
}

/* ---------------------------------
   API入口
--------------------------------- */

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

    /* ---------------------------------
       ログインIDからメールアドレスを検索
    --------------------------------- */

    if (action === "resolve") {
      const loginId = String(body.loginId || "").trim().toLowerCase();

      const isSharedCoach = loginId === SHARED_COACH_LOGIN_ID;

      if (
        !isSharedCoach &&
        !/^sanda\.(\d{1,3}|s\d{3})$/.test(loginId)
      ) {
        return json({ error: "ログインIDを確認してください" }, 400);
      }

      if (isSharedCoach) {
        const result = await ensureSharedCoachAccount(
          secret,
          String(env.COMMON_LOGIN_PASSWORD || "")
        );

        const users = await getUsers(secret);
        const found = users.find(u => u.id === result.user_id);

        if (!found || isBanned(found)) {
          return json({
            error: "指導者共通アカウントを確認できません"
          }, 404);
        }

        return json({ email: found.email });
      }

      const users = await getUsers(secret);

      const found = users.find(u =>
        (u.user_metadata?.login_ids || []).includes(loginId)
      );

      if (!found || isBanned(found)) {
        return json({
          error: "アカウントが見つからないか停止中です"
        }, 404);
      }

      const legacyCoach = await isLegacyCoachLogin(
        secret,
        loginId,
        found
      );

      if (legacyCoach) {
        return json({
          error: "この指導者アカウントは現在使用できません。指導者共通IDをご利用ください。"
        }, 403);
      }

      return json({ email: found.email });
    }

    /* ---------------------------------
       ここから管理者認証
    --------------------------------- */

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

    // 管理者の操作時に年度切り替え処理を確認・実行
    const retirement = await retireExpiredCohorts(secret);

    if (action === "retire_16") {
      return json({
        success: true,
        ...retirement
      });
    }

    /* ---------------------------------
       イベント削除
    --------------------------------- */

    if (action === "delete_event") {
      const eventId = String(body.eventId || "");

      if (!/^[0-9a-f-]{36}$/i.test(eventId)) {
        return json({ error: "イベント情報が不正です" }, 400);
      }

      const result = await api(
        "/rest/v1/rpc/admin_delete_event",
        secret,
        {
          method: "POST",
          body: JSON.stringify({
            p_event_id: eventId
          })
        }
      );

      return json(result);
    }

    /* ---------------------------------
       イベント編集
       配車回答の要否に対応
       回答期限は日本時間23:59:59
    --------------------------------- */

    if (action === "update_event" || action === "admin_update_event") {
      const eventId = String(body.eventId || "");
      const title = String(body.title || "").trim();
      const eventDate = String(body.eventDate || "");
      const location = String(body.location || "");
      const notes = String(body.notes || "");
      const deadline = String(body.deadline || "");
      const playerIds = body.playerIds;
      const requiresVehicle = body.requiresVehicle;

      if (!/^[0-9a-f-]{36}$/i.test(eventId)) {
        return json({ error: "イベント情報が不正です" }, 400);
      }

      if (!title) {
        return json({ error: "イベント名を入力してください" }, 400);
      }

      if (title.length > 100) {
        return json({ error: "イベント名は100文字以内にしてください" }, 400);
      }

      if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) {
        return json({ error: "イベント日付を確認してください" }, 400);
      }

      if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline)) {
        return json({ error: "回答期限を確認してください" }, 400);
      }

      const deadlineDate = new Date(
        `${deadline}T23:59:59+09:00`
      );

      if (!Number.isFinite(deadlineDate.getTime())) {
        return json({ error: "回答期限を確認してください" }, 400);
      }

      if (typeof requiresVehicle !== "boolean") {
        return json({
          error: "配車回答の要否を選択してください"
        }, 400);
      }

      if (
        !Array.isArray(playerIds) ||
        playerIds.length === 0 ||
        playerIds.some(id => !/^[0-9a-f-]{36}$/i.test(String(id)))
      ) {
        return json({
          error: "対象選手を1人以上選択してください"
        }, 400);
      }

      const result = await api(
        "/rest/v1/rpc/admin_update_event",
        secret,
        {
          method: "POST",
          body: JSON.stringify({
            p_event_id: eventId,
            p_title: title,
            p_event_date: eventDate,
            p_location: location,
            p_notes: notes,
            p_response_deadline: deadlineDate.toISOString(),
            p_player_ids: playerIds,
            p_requires_vehicle: requiresVehicle
          })
        }
      );

      return json(result);
    }

    /* ---------------------------------
       保護者アカウント一覧
    --------------------------------- */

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

    /* ---------------------------------
       新規選手登録
    --------------------------------- */

    if (action === "new_recruit") {
      const cohort = Number(body.cohort);
      const jersey = Number(body.jersey);
      const fullName = String(body.fullName || "").trim();
      const siblingPlayerId = String(body.siblingPlayerId || "");
      const password = String(body.password || "");

      if (!Number.isInteger(cohort)) {
        return json({ error: "期を確認してください" }, 400);
      }

      if (!Number.isInteger(jersey) || jersey < 0 || jersey > 99) {
        return json({
          error: "背番号は0〜99で入力してください"
        }, 400);
      }

      if (!fullName) {
        return json({ error: "選手名を入力してください" }, 400);
      }

      await checkJerseyDuplicate(secret, cohort, jersey);

      if (siblingPlayerId) {
        const result = await addSibling(
          secret, cohort, jersey, fullName, siblingPlayerId
        );
        return json({ success: true, ...result });
      }

      if (password.length < 8) {
        return json({
          error: "新しい世帯のパスワードは8文字以上にしてください"
        }, 400);
      }

      const result = await createNewHousehold(
        secret, cohort, jersey, fullName, password
      );

      return json({ success: true, ...result });
    }

    /* ---------------------------------
       保護者アカウント作成・再設定
    --------------------------------- */

    if (action === "create") {
      const cohort = Number(body.cohort);
      const jersey = String(body.jersey || "").trim();
      const password = String(body.password || "");

      if (!Number.isInteger(cohort) || !/^\d{1,2}$/.test(jersey)) {
        return json({ error: "期と背番号を確認してください" }, 400);
      }

      try {
        validateRecruitCohort(cohort);
      } catch (e) {
        return json({ error: e.message }, 400);
      }

      if (password.length < 8) {
        return json({
          error: "共通パスワードは8文字以上にしてください"
        }, 400);
      }

      const householdId = await getHouseholdId(
        secret, cohort, jersey
      );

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
        const existingUser = users.find(u =>
          u.id === existing[0].user_id
        );

        if (!existingUser) {
          throw new Error("既存アカウントを確認できません");
        }

        await api(
          `/auth/v1/admin/users/${existingUser.id}`,
          secret,
          {
            method: "PUT",
            body: JSON.stringify({
              password,
              ban_duration: "none",
              user_metadata: {
                ...(existingUser.user_metadata || {}),
                login_ids: loginIds
              }
            })
          }
        );

        return json({
          success: true,
          updated: true,
          login_ids: loginIds
        });
      }

      const result = await createHouseholdAccount(
        secret, householdId, password
      );

      return json({
        success: true,
        login_ids: result.login_ids || loginIds
      });
    }

    /* ---------------------------------
       保護者アカウント一括作成
    --------------------------------- */

    if (action === "bulk_create") {
      const password = String(body.password || "");
      const offset = Math.max(0, Number(body.offset) || 0);

      if (password.length < 8) {
        return json({
          error: "共通パスワードは8文字以上にしてください"
        }, 400);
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
        activePlayers.map(p => linkMap.get(p.id)).filter(Boolean)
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
          ...await createHouseholdAccount(
            secret, householdId, password
          )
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

    /* ---------------------------------
       保護者アカウント停止・再開
    --------------------------------- */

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
        return json({
          error: "停止・再開できないアカウントです"
        }, 400);
      }

      const targetUsers = await getUsers(secret);
      const targetUser = targetUsers.find(u => u.id === userId);

      if (
        targetUser &&
        String(targetUser.email || "").toLowerCase() ===
          ADMIN_EMAIL.toLowerCase()
      ) {
        return json({
          error: "管理者アカウントは停止・再開できません"
        }, 403);
      }

      await api(`/auth/v1/admin/users/${userId}`, secret, {
        method: "PUT",
        body: JSON.stringify({
          ban_duration: action === "disable" ? "876000h" : "none"
        })
      });

      return json({ success: true });
    }

    /* ---------------------------------
       指導者管理
       個人別の新規作成・停止は廃止
    --------------------------------- */

    if (action === "coach_list") {
      return json({ coaches: await listCoaches(secret) });
    }

    if (
      action === "coach_create" ||
      action === "coach_disable" ||
      action === "coach_enable"
    ) {
      return json({
        error: "個人別指導者アカウントの管理は終了しました。共通IDをご利用ください。"
      }, 410);
    }

    return json({
      error: "操作が指定されていません"
    }, 400);

  } catch (error) {
    return json({
      error: error.message || "処理に失敗しました"
    }, 500);
  }
}
