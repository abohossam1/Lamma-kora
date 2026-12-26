// scripts/send-push.mjs
// بيقرأ الإشعارات المستحقة من جدول push_outbox ويبعتها للموبايلات المشتركة،
// وبعدها بيعلّمها "اتبعتت". بيشتغل من GitHub Actions كل 5 دقايق.
//
// المفاتيح بتتقرأ من GitHub Secrets، مش مكتوبة هنا.

import { setVapidDetails, sendNotification } from 'web-push';

const SUPABASE_URL = (process.env.SUPABASE_URL || '').trim().replace(/\/+$/, '');
const SERVICE_ROLE_KEY = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
const VAPID_PUBLIC_KEY = (process.env.VAPID_PUBLIC_KEY || '').trim();
const VAPID_PRIVATE_KEY = (process.env.VAPID_PRIVATE_KEY || '').trim();
const VAPID_SUBJECT = (process.env.VAPID_SUBJECT || 'mailto:no-reply@example.com').trim();

const BATCH_SIZE = 50; // أقصى عدد إشعارات في الدورة الواحدة
const MAX_ATTEMPTS = 5; // بعد كده بنبطّل نحاول

function fail(message) {
  console.error('FAILED: ' + message);
  process.exit(1);
}

if (!SUPABASE_URL) fail('SUPABASE_URL مش موجود في الـ secrets');
if (!SERVICE_ROLE_KEY) fail('SUPABASE_SERVICE_ROLE_KEY مش موجود في الـ secrets');
if (!VAPID_PUBLIC_KEY) fail('VAPID_PUBLIC_KEY مش موجود في الـ secrets');
if (!VAPID_PRIVATE_KEY) fail('VAPID_PRIVATE_KEY مش موجود في الـ secrets');

setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);

const headers = {
  apikey: SERVICE_ROLE_KEY,
  Authorization: 'Bearer ' + SERVICE_ROLE_KEY,
  'Content-Type': 'application/json'
};

let headerMode = 'both';

async function rest(path, options = {}) {
  const attempt = mode => {
    const merged = { ...headers, ...(options.headers || {}) };
    if (mode === 'apikey-only') delete merged.Authorization;
    return fetch(SUPABASE_URL + '/rest/v1/' + path, { ...options, headers: merged });
  };

  let response = await attempt(headerMode);

  // المفاتيح الجديدة (sb_secret_...) أحيانًا بتحتاج الـ apikey لوحده.
  if ((response.status === 401 || response.status === 403) && headerMode === 'both') {
    response = await attempt('apikey-only');
    if (response.ok) {
      headerMode = 'apikey-only';
      console.log('بستخدم apikey لوحده للمصادقة.');
    }
  }

  const text = await response.text();

  if (!response.ok) {
    throw new Error(`${options.method || 'GET'} ${path} -> ${response.status} ${text.slice(0, 300)}`);
  }

  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch (error) {
    return null;
  }
}

const enc = value => encodeURIComponent(String(value));

async function markSent(id) {
  await rest(`push_outbox?id=eq.${enc(id)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ sent_at: new Date().toISOString() })
  });
}

async function bumpAttempts(id, currentAttempts, message) {
  await rest(`push_outbox?id=eq.${enc(id)}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({
      attempts: Number(currentAttempts || 0) + 1,
      last_error: String(message).slice(0, 500)
    })
  });
}

async function deleteSubscription(id) {
  try {
    await rest(`push_subscriptions?id=eq.${enc(id)}`, { method: 'DELETE' });
  } catch (error) {
    console.warn('  مقدرتش أمسح اشتراك ميت: ' + error.message);
  }
}

async function main() {
  const nowIso = new Date().toISOString();

  const due = (await rest(
    'push_outbox?select=id,user_id,title,body,url,match_id,attempts' +
      `&sent_at=is.null&send_after=lte.${enc(nowIso)}&attempts=lt.${MAX_ATTEMPTS}` +
      `&order=send_after.asc&limit=${BATCH_SIZE}`
  )) || [];

  if (!due.length) {
    console.log('مفيش إشعارات مستحقة دلوقتي.');
    return;
  }

  // لو الماتش اتحذف، تذكيره ملوش لازمة.
  const matchIds = [...new Set(due.map(row => row.match_id).filter(Boolean))];
  const liveMatches = new Set();

  if (matchIds.length) {
    const rows = (await rest(`matches?select=id&id=in.(${matchIds.map(enc).join(',')})`)) || [];
    rows.forEach(row => liveMatches.add(String(row.id)));
  }

  console.log('مستحق: ' + due.length);

  let sent = 0;
  let skipped = 0;
  let retried = 0;

  for (const row of due) {
    if (row.match_id && !liveMatches.has(String(row.match_id))) {
      console.log(`- تخطي ${row.id}: الماتش ${row.match_id} اتحذف`);
      await markSent(row.id);
      skipped++;
      continue;
    }

    const subscriptions = (await rest(
      `push_subscriptions?select=id,endpoint,p256dh,auth&user_id=eq.${enc(row.user_id)}`
    )) || [];

    if (!subscriptions.length) {
      console.log(`- تخطي ${row.id}: صاحب الإشعار لسه مفيش جهاز مسجل`);
      await markSent(row.id);
      skipped++;
      continue;
    }

    const payload = JSON.stringify({
      title: row.title,
      body: row.body,
      url: row.url || undefined
    });

    let delivered = 0;
    let dead = 0;
    let failedMessage = null;

    for (const subscription of subscriptions) {
      try {
        await sendNotification(
          {
            endpoint: subscription.endpoint,
            keys: { p256dh: subscription.p256dh, auth: subscription.auth }
          },
          payload,
          { TTL: 3600 }
        );
        delivered++;
      } catch (error) {
        const status = error.statusCode;

        if (status === 404 || status === 410) {
          dead++;
          await deleteSubscription(subscription.id);
        } else {
          failedMessage = `${status || ''} ${error.message || error}`.trim();
          console.warn(`  فشل إرسال ${row.id}: ${failedMessage}`);
        }
      }
    }

    if (delivered > 0 || !failedMessage) {
      await markSent(row.id);
      console.log(`- اتبعت ${row.id} لـ ${delivered} جهاز${dead ? ` واتمسح ${dead} اشتراك ميت` : ''}`);
      sent++;
    } else {
      await bumpAttempts(row.id, row.attempts, failedMessage);
      console.log(`- هيحاول تاني ${row.id}: ${failedMessage}`);
      retried++;
    }
  }

  console.log(`خلصنا. اتبعت=${sent} اتخطى=${skipped} هيحاول تاني=${retried}`);
}

main().catch(error => {
  console.error('FAILED: ' + (error && error.stack ? error.stack : error));
  process.exit(1);
});
