/**
 * auth-proxy usage normalization. No Docker, no network, no credential.
 *
 * The fixtures are REAL payloads captured from api.anthropic.com/api/oauth/usage
 * and chatgpt.com/backend-api/wham/usage — structure, key names and value types
 * are verbatim, including the codenamed buckets Anthropic ships for unreleased
 * features. Only the identifying values are substituted, since a real account's
 * email does not belong in a repo; the assertions below check those
 * substitutes never reach the response, which is the property that matters.
 *
 * If either vendor changes shape, these are what should fail.
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeAnthropicUsage,
  normalizeChatgptUsage,
  windowLabel,
  pct,
  isoOrNull,
} from "../auth-proxy/usage.js";

/** Pro plan: the two headline windows populated, per-model buckets null. */
const ANTHROPIC_PRO = {
  five_hour: {
    utilization: 40,
    resets_at: "2026-08-09T18:40:00.336345+00:00",
    limit_dollars: null,
    used_dollars: null,
    remaining_dollars: null,
  },
  seven_day: {
    utilization: 35,
    resets_at: "2026-08-14T06:00:00.336368+00:00",
    limit_dollars: null,
    used_dollars: null,
    remaining_dollars: null,
  },
  seven_day_oauth_apps: null,
  seven_day_opus: null,
  seven_day_sonnet: null,
  // Unreleased-feature buckets. Present, codenamed, and not ours to interpret.
  tangelo: null,
  iguana_necktie: null,
  nimbus_quill: { utilization: 0, resets_at: null },
  cinder_cove: null,
  amber_ladder: null,
  extra_usage: {
    is_enabled: true,
    monthly_limit: 1000,
    used_credits: 137,
    utilization: 13.700000000000001,
    currency: "USD",
  },
  spend: {
    used: { amount_minor: 137, currency: "USD", exponent: 2 },
    limit: { amount_minor: 1000, currency: "USD", exponent: 2 },
    percent: 14,
  },
};

/** Free ChatGPT plan: ONE window, and it is 30 days rather than 5 hours. */
const CHATGPT_FREE = {
  user_id: "user-FIXTUREUSERID",
  account_id: "00000000-0000-4000-8000-000000000000",
  email: "fixture@example.invalid",
  plan_type: "free",
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: {
      used_percent: 9,
      limit_window_seconds: 2_592_000,
      reset_after_seconds: 2_340_087,
      reset_at: 1_788_637_909,
    },
    secondary_window: null,
  },
  credits: { has_credits: false, unlimited: false, balance: null },
  promo: { campaign_id: "fixture-campaign", message: "fixture promo copy" },
};

test("anthropic - reads the two headline windows", () => {
  const { windows } = normalizeAnthropicUsage(ANTHROPIC_PRO);

  assert.deepEqual(
    windows.map((w) => w.key),
    ["five_hour", "seven_day"],
  );
  assert.deepEqual(windows[0], {
    key: "five_hour",
    label: "5h",
    utilization: 40,
    resetsAt: "2026-08-09T18:40:00.336Z",
    // This endpoint never states a window length; naming one would be a guess.
    windowSeconds: null,
  });
  assert.equal(windows[1].utilization, 35);
});

test("anthropic - codenamed buckets are never surfaced", () => {
  const { windows } = normalizeAnthropicUsage(ANTHROPIC_PRO);
  const keys = windows.map((w) => w.key);

  // nimbus_quill is populated in the fixture, not merely null: ranging over
  // the object's keys instead of a fixed list would have leaked it.
  for (const codename of ["nimbus_quill", "tangelo", "iguana_necktie", "cinder_cove"]) {
    assert.ok(!keys.includes(codename), `${codename} must not appear in windows`);
  }
});

test("anthropic - spend and credits do not cross the boundary", () => {
  const serialized = JSON.stringify(normalizeAnthropicUsage(ANTHROPIC_PRO));
  for (const leak of ["extra_usage", "used_credits", "amount_minor", "137", "1000"]) {
    assert.ok(!serialized.includes(leak), `"${leak}" must not survive normalization`);
  }
});

test("anthropic - per-model weekly windows appear only when the plan has them", () => {
  const max = {
    ...ANTHROPIC_PRO,
    seven_day_opus: { utilization: 88.25, resets_at: "2026-08-14T06:00:00+00:00" },
  };
  const { windows } = normalizeAnthropicUsage(max);
  const opus = windows.find((w) => w.key === "seven_day_opus");

  assert.equal(opus.label, "7d opus");
  // 88.25 → 88.3: one decimal, so a float artifact never reaches the client.
  assert.equal(opus.utilization, 88.3);
});

test("anthropic - limitReached is derived, since upstream sends no boolean", () => {
  assert.equal(normalizeAnthropicUsage(ANTHROPIC_PRO).limitReached, false);

  const exhausted = { ...ANTHROPIC_PRO, five_hour: { utilization: 100, resets_at: null } };
  assert.equal(normalizeAnthropicUsage(exhausted).limitReached, true);
});

test("chatgpt - window length comes from the payload, not from the window's name", () => {
  const { windows, planType } = normalizeChatgptUsage(CHATGPT_FREE);

  assert.equal(windows.length, 1);
  assert.deepEqual(windows[0], {
    key: "primary",
    // A free account's primary window is 30 days. Labelling it "5h" because it
    // is "primary" is the bug this asserts against.
    label: "30d",
    utilization: 9,
    resetsAt: "2026-09-05T19:51:49.000Z",
    windowSeconds: 2_592_000,
  });
  assert.equal(planType, "free");
});

test("chatgpt - a paid account's two windows both come through", () => {
  const paid = {
    ...CHATGPT_FREE,
    plan_type: "plus",
    rate_limit: {
      allowed: true,
      limit_reached: true,
      primary_window: {
        used_percent: 100,
        limit_window_seconds: 18_000,
        reset_at: 1_788_637_909,
      },
      secondary_window: {
        used_percent: 41,
        limit_window_seconds: 604_800,
        reset_at: 1_789_000_000,
      },
    },
  };

  const { windows, limitReached, planType } = normalizeChatgptUsage(paid);
  assert.deepEqual(
    windows.map((w) => [w.key, w.label]),
    [
      ["primary", "5h"],
      ["secondary", "7d"],
    ],
  );
  // Reported by upstream here rather than derived, unlike Anthropic's.
  assert.equal(limitReached, true);
  assert.equal(planType, "plus");
});

test("chatgpt - account identity does not cross the boundary", () => {
  const serialized = JSON.stringify(normalizeChatgptUsage(CHATGPT_FREE));
  for (const leak of [
    "fixture@example.invalid",
    "user-FIXTUREUSERID",
    "00000000-0000-4000-8000-000000000000",
    "email",
    "account_id",
    "promo",
  ]) {
    assert.ok(!serialized.includes(leak), `"${leak}" must not survive normalization`);
  }
});

test("both - a payload with nothing usable yields no windows rather than throwing", () => {
  // The realistic version of this is an endpoint that changes shape under us.
  for (const body of [{}, null, undefined, { rate_limit: {} }, { five_hour: {} }]) {
    assert.deepEqual(normalizeAnthropicUsage(body).windows, []);
    assert.deepEqual(normalizeChatgptUsage(body).windows, []);
  }
});

test("windowLabel - reports unrecognized lengths instead of guessing", () => {
  assert.equal(windowLabel(18_000), "5h");
  assert.equal(windowLabel(604_800), "7d");
  assert.equal(windowLabel(2_592_000), "30d");
  assert.equal(windowLabel(5_400), "90m");
  assert.equal(windowLabel(0), null);
  assert.equal(windowLabel(null), null);
});

test("pct / isoOrNull - float artifacts and unparseable timestamps", () => {
  assert.equal(pct(13.700000000000001), 13.7);
  assert.equal(pct(null), null);
  assert.equal(pct("40"), null);

  assert.equal(isoOrNull(1_788_637_909), "2026-09-05T19:51:49.000Z");
  assert.equal(isoOrNull("2026-08-09T18:40:00.336345+00:00"), "2026-08-09T18:40:00.336Z");
  // Never the string "Invalid Date".
  assert.equal(isoOrNull("not a date"), null);
  assert.equal(isoOrNull(null), null);
});
