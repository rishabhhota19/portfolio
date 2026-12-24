/**
 * Portfolio → Google Sheets logger: one row per visit in the "Sessions" tab, and the site's emails.
 *
 * Setup (once):
 *   1. Create a Google Sheet. Extensions → Apps Script. Replace Code.gs with this file.
 *   2. Project Settings → Script properties → add two different long random strings:
 *        SHARED_SECRET  for rows   (the same value goes in Vercel as GOOGLE_SHEETS_SECRET)
 *        MAIL_SECRET    for emails (the same value goes in Vercel as GOOGLE_SHEETS_MAIL_SECRET, and in the warm
 *                       Worker as SHEETS_MAIL_SECRET: wrangler secret put SHEETS_MAIL_SECRET --config cloudflare/warm/wrangler.jsonc)
 *   3. Deploy → New deployment → Web app. Execute as: Me. Who has access: Anyone.
 *      Copy the /exec URL into Vercel as GOOGLE_SHEETS_WEBHOOK_URL.
 *   4. After editing this file later: Deploy → Manage deployments → Edit → New version (same URL).
 *
 * Rows are upserted by Session ID. Empty incoming values never overwrite filled cells, so the visit beacon,
 * chat summaries and a lead submission all land in the same row. A lead or call request is emailed to you on its own
 * (Resend, or the signed mail below); only when that email could not go does the site send its row with
 * notify: true, and this script emails the row to your own inbox (MailApp, free).
 * Privacy: IP addresses older than 90 days are blanked automatically (checked once a day).
 *
 * Email is stricter than rows, because it goes out from your own Gmail. It has its own secret, and that secret is
 * never sent: each message is signed (an HMAC of the exact message, which carries the time it was made), so a
 * request seen in transit can't be altered, replayed later, or used to learn the secret. Mail is plain text, with
 * no sender name or HTML from the caller. It goes to you, with one exception: the short note that declines a
 * call request, which goes to the address the booking was made with. Its words are fixed here, the caller only fills
 * in the visitor's first name and the slot's start time (written out here, in India time), it goes once per booking,
 * and at most OUTSIDE_PER_DAY a day.
 */

var SHEET_NAME = 'Sessions';
var IP_RETENTION_DAYS = 90;
var SITE_URL = 'https://rishabh-hota.vercel.app'; // the only link a decline note carries
var SENDER_NAME = 'Rishabh Hota'; // how a decline note is signed and who it is from
var MAIL_MAX_AGE_MS = 5 * 60 * 1000; // a signed email older than this is refused
var OUTSIDE_PER_DAY = 20; // decline notes to visitors, a day
var TIME_ZONE = 'Asia/Kolkata'; // how a decline note writes the time: "Fri, 4 Dec, 10:30 am IST"

// [header, key in the JSON row, column width]
var COLUMNS = [
  // the visit
  ['Session ID', 'sessionId', 110],
  ['Started', 'startedAt', 130],
  ['Last seen', 'lastSeen', 130],
  ['Time on site', 'timeOnSite', 90],
  ['Pages viewed', 'pageCount', 80],
  ['Pages', 'pages', 260],
  ['Entry page', 'entryPage', 140],
  ['Exit page', 'exitPage', 140],
  ['Source', 'source', 110],
  ['Referrer', 'referrer', 140],
  ['Campaign (UTM)', 'utm', 130],
  ['Returning?', 'returning', 80],
  ['Actions', 'actions', 220],
  // where and network
  ['IP', 'ip', 120],
  ['IP hash', 'ipHash', 120],
  ['City', 'city', 110],
  ['Region', 'region', 70],
  ['Country', 'country', 60],
  ['Timezone', 'timezone', 120],
  ['Network / company', 'network', 180],
  // device
  ['Device', 'device', 70],
  ['OS', 'os', 70],
  ['Browser', 'browser', 70],
  ['Screen', 'screen', 80],
  ['Language', 'language', 70],
  // the chat
  ['Chats', 'chats', 50],
  ['Messages', 'messages', 70],
  ['Tokens in', 'tokensIn', 70],
  ['Tokens out', 'tokensOut', 70],
  ['Tokens total', 'tokensTotal', 80],
  ['LLM calls', 'llmCalls', 60],
  ['Models', 'models', 180],
  ['Model switches', 'switches', 70],
  ['Avg latency (ms)', 'avgLatency', 90],
  ['Summary tokens', 'summaryTokens', 80],
  ['Intent', 'intent', 130],
  ['Topics asked', 'topics', 220],
  ['Summary', 'summary', 380],
  ['Suggested follow-up', 'followUp', 260],
  ['Chat end reason', 'chatEndReason', 110],
  // the lead: what the visitor typed into "Share your details" or the booking card; without those, what the chat's
  // AI summary picked out when they named themselves in the chat
  ['Lead?', 'leadShared', 50],
  ['Name', 'visitorName', 140],
  ['Email', 'email', 190],
  ['Phone', 'phone', 120],
  ['Company', 'company', 140],
  ['Role hiring for', 'role', 160],
  ['Recruiter note', 'recruiterNote', 220],
];

var DATE_KEYS = { startedAt: true, lastSeen: true };
var WRAP_KEYS = ['pages', 'actions', 'topics', 'summary', 'followUp', 'recruiterNote'];

function doPost(e) {
  try {
    var body = JSON.parse(e.postData.contents);
    // An email from the site: its own secret and checks (mail_ below), never mixed with rows.
    if (body.mail !== undefined) return json_(mail_(body));

    var expected = PropertiesService.getScriptProperties().getProperty('SHARED_SECRET');
    if (!expected || !sameText_(String(body.secret || ''), expected)) return json_({ ok: false, error: 'unauthorized' });
    // A batch of { row, notify } items (the site queues writes that failed while the sheet was busy).
    var items = (body.items || [{ row: body.row, notify: body.notify }]).filter(function (it) {
      return it && it.row && it.row.sessionId;
    });
    if (!items.length) return json_({ ok: false, error: 'missing row' });

    var lock = LockService.getScriptLock();
    lock.waitLock(20000);
    try {
      dropRetiredColumns_();
      items.forEach(function (it) { upsert_(it.row); });
      blankOldIpsDaily_();
    } finally {
      lock.releaseLock();
    }
    // The rows are in. An email that can't go (Gmail's daily limit, a bad address) is reported, so the site tries that
    // one again; it must not fail the batch, or every row in it would be sent, and emailed, again.
    var unmailed = [];
    items.forEach(function (it) {
      if (!it.notify) return;
      try { notify_(it.row); } catch (err) { unmailed.push(String(it.row.sessionId)); }
    });
    return json_({ ok: true, rows: items.length, unmailed: unmailed });
  } catch (err) {
    return json_({ ok: false, error: String(err) });
  }
}

// { mail: "<the message as JSON text>", sig: "<hex HMAC-SHA256 of that text with MAIL_SECRET>" }. The message is
// { at, subject, body, replyTo? } for an email to you, or { at, decline: { booking, to, first, start } } for the note
// that declines a call request (start: the slot's start, an ISO time in UTC). `at` is when the site made it, in
// milliseconds.
function mail_(signed) {
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('MAIL_SECRET');
  var text = signed.mail;
  var sig = String(signed.sig || '');
  if (!secret || typeof text !== 'string' || !sameText_(hmacHex_(text, secret), sig)) return { ok: false, error: 'unauthorized' };
  var m = JSON.parse(text);
  var age = Date.now() - Number(m.at);
  if (!(age > -60000 && age < MAIL_MAX_AGE_MS)) return { ok: false, error: 'expired' }; // a minute's clock drift is fine
  // Each signed message works once: the cache outlives MAIL_MAX_AGE_MS, after which `at` refuses it anyway.
  var cache = CacheService.getScriptCache();
  if (cache.get('sig:' + sig)) return { ok: false, error: 'already sent' };
  cache.put('sig:' + sig, '1', 600);

  var me = Session.getEffectiveUser().getEmail();
  if (!m.decline) {
    var own = { to: me, subject: String(m.subject || '').slice(0, 200), body: String(m.body || '').slice(0, 20000) };
    if (m.replyTo && EMAIL_.test(String(m.replyTo))) own.replyTo = String(m.replyTo);
    MailApp.sendEmail(own);
    return { ok: true, mailed: 1 };
  }

  var d = m.decline;
  var first = String(d.first || '').trim();
  var when = slotLabel_(d.start);
  if (!/^rh[a-v0-9]{32}$/.test(String(d.booking)) || !EMAIL_.test(String(d.to)) || String(d.to).length > 120
      || !FIRST_NAME_.test(first) || !when) {
    return { ok: false, error: 'bad decline' };
  }
  if (cache.get('declined:' + d.booking)) return { ok: false, error: 'already sent' }; // one note per booking
  var today = new Date().toISOString().slice(0, 10);
  var count = (props.getProperty('OUTSIDE_MAILS') || '').split(':');
  var sent = count[0] === today ? Number(count[1]) || 0 : 0;
  if (sent >= OUTSIDE_PER_DAY) return { ok: false, error: 'daily cap' };
  props.setProperty('OUTSIDE_MAILS', today + ':' + (sent + 1));
  cache.put('declined:' + d.booking, '1', 21600);
  MailApp.sendEmail({
    to: String(d.to),
    replyTo: me,
    name: SENDER_NAME,
    subject: 'Your call request for ' + when,
    body: [
      'Hi ' + first + ',',
      '',
      'Thanks for asking for a call through my portfolio. I can\'t make ' + when + ', I\'m afraid.',
      'Reply to this email and we\'ll find another time, or pick a new slot on ' + SITE_URL + '.',
      '',
      SENDER_NAME.split(' ')[0],
    ].join('\n'),
  });
  return { ok: true, mailed: 1 };
}

var EMAIL_ = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// What a decline note may carry: one word for the name (nothing a mail app would turn into a link) and the slot's start
// as the site keeps it, an ISO time in UTC ("2026-12-04T05:00:00.000Z"). Anything else is refused, and the site tells
// you to write yourself.
var FIRST_NAME_ = /^[^\s@<>\/\\:.]{1,40}$/;
var START_ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

// The slot's start in India time, "Fri, 4 Dec, 10:30 am IST", or '' if it isn't a start time the site would send.
function slotLabel_(start) {
  var iso = String(start || '');
  var date = new Date(iso);
  if (!START_.test(iso) || isNaN(date.getTime())) return '';
  var time = Utilities.formatDate(date, TIME_ZONE, 'h:mm a').toLowerCase();
  return Utilities.formatDate(date, TIME_ZONE, 'EEE, d MMM') + ', ' + time + ' IST';
}

function hmacHex_(text, key) {
  var bytes = Utilities.computeHmacSha256Signature(text, key, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

// Compares two strings in time that doesn't depend on where they first differ.
function sameText_(a, b) {
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function doGet() {
  return json_({ ok: true, service: 'portfolio-agent-logger' });
}

function col_(key) {
  for (var i = 0; i < COLUMNS.length; i++) if (COLUMNS[i][1] === key) return i;
  return -1;
}

function upsert_(row) {
  var sheet = sheet_();
  var values = COLUMNS.map(function (c) {
    var v = row[c[1]];
    if (v === undefined || v === null) return '';
    if (DATE_KEYS[c[1]] && v) return new Date(v);
    return typeof v === 'string' ? v.slice(0, 5000) : v;
  });

  var found = sheet
    .getRange(2, 1, Math.max(sheet.getLastRow() - 1, 1), 1)
    .createTextFinder(String(row.sessionId))
    .matchEntireCell(true)
    .findNext();

  if (!found) {
    sheet.insertRowBefore(2); // newest visits on top
    styleRow_(sheet, 2);
    sheet.getRange(2, 1, 1, values.length).setValues([values]);
    return;
  }

  // Only the cells this row fills are written, each as the site sent it. The rest are never read and written back:
  // a cell read from the sheet has lost its "keep as text" mark, so "=..." typed by a visitor would become a live
  // formula, and "+91..." a number, on the row's next update.
  var r = found.getRow();
  var started = col_('startedAt');
  if (values[started]) {
    var first = sheet.getRange(r, started + 1).getValue();
    if (first && first < values[started]) values[started] = ''; // keep the earliest start
  }
  for (var i = 0; i < values.length; i++) {
    if (values[i] === '') continue;
    var from = i;
    while (i + 1 < values.length && values[i + 1] !== '') i++;
    sheet.getRange(r, from + 1, 1, i - from + 1).setValues([values.slice(from, i + 1)]);
  }
}

// Columns the site no longer sends are deleted from an existing sheet once, so the columns after them line up with
// COLUMNS again (rows are written by position). "Lat, Lon" went on 3 Dec 2026: a city is all the sheet needs.
var RETIRED_HEADERS = ['Lat, Lon'];

function dropRetiredColumns_() {
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('RETIRED_DROPPED') === RETIRED_HEADERS.join('|')) return;
  var sheet = sheet_();
  RETIRED_HEADERS.forEach(function (name) {
    var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    var i = header.indexOf(name);
    if (i >= 0) sheet.deleteColumn(i + 1);
  });
  props.setProperty('RETIRED_DROPPED', RETIRED_HEADERS.join('|'));
}

// Blanks IP addresses older than IP_RETENTION_DAYS (by "Last seen"). Runs at most once a day.
function blankOldIpsDaily_() {
  var props = PropertiesService.getScriptProperties();
  var today = new Date().toISOString().slice(0, 10);
  if (props.getProperty('IPS_BLANKED_ON') === today) return;
  props.setProperty('IPS_BLANKED_ON', today);

  var sheet = sheet_();
  var rows = sheet.getLastRow() - 1;
  if (rows < 1) return;
  var cutoff = new Date(Date.now() - IP_RETENTION_DAYS * 86400000);
  var seenCol = col_('lastSeen') + 1, ipCol = col_('ip') + 1;
  var seen = sheet.getRange(2, seenCol, rows, 1).getValues();
  var ips = sheet.getRange(2, ipCol, rows, 1).getValues();
  var changed = false;
  for (var i = 0; i < rows; i++) {
    if (ips[i][0] && seen[i][0] instanceof Date && seen[i][0] < cutoff) {
      ips[i][0] = '';
      changed = true;
    }
  }
  if (changed) sheet.getRange(2, ipCol, rows, 1).setValues(ips);
}

// Plain-text lead alert to the sheet owner (you). Reply goes straight to the recruiter.
function notify_(row) {
  var text = function (v) { return typeof v === 'string' ? v.replace(/^'/, '') : v; }; // the sender's "keep as text" mark
  Object.keys(row).forEach(function (k) { row[k] = text(row[k]); });
  var where = [row.city, row.country].filter(String).join(', ');
  var body = [
    'Name: ' + (row.visitorName || ''),
    'Email: ' + (row.email || ''),
    'Phone: ' + (row.phone || '-'),
    'Company: ' + (row.company || '-'),
    'Hiring for: ' + (row.role || '-'),
    'Their note: ' + (row.recruiterNote || '-'),
    '',
    'Chat summary: ' + (row.summary || '-'),
    'Suggested follow-up: ' + (row.followUp || '-'),
    '',
    'From: ' + (where || '-') + (row.network ? ' (' + row.network + ')' : ''),
    'Sheet: ' + SpreadsheetApp.getActiveSpreadsheet().getUrl(),
  ].join('\n');
  var mail = {
    to: Session.getEffectiveUser().getEmail(),
    subject: 'New recruiter lead: ' + (row.visitorName || 'someone') + (row.company ? ' (' + row.company + ')' : ''),
    body: body,
  };
  if (row.email) mail.replyTo = row.email;
  MailApp.sendEmail(mail);
}

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (sheet) return sheet;

  sheet = ss.insertSheet(SHEET_NAME, 0);
  sheet.getRange(1, 1, 1, COLUMNS.length)
    .setValues([COLUMNS.map(function (c) { return c[0]; })])
    .setFontWeight('bold')
    .setBackground('#15140f')
    .setFontColor('#f4f1ea');
  sheet.setFrozenRows(1);
  sheet.setFrozenColumns(1);
  COLUMNS.forEach(function (c, i) {
    sheet.setColumnWidth(i + 1, c[2]);
  });
  return sheet;
}

// A new row sits under the header and would copy its dark style, so set its look explicitly.
function styleRow_(sheet, r) {
  sheet.getRange(r, 1, 1, COLUMNS.length)
    .setFontWeight('normal')
    .setBackground(null)
    .setFontColor(null)
    .setWrap(false)
    .setVerticalAlignment('top');
  Object.keys(DATE_KEYS).forEach(function (key) {
    sheet.getRange(r, col_(key) + 1).setNumberFormat('dd mmm yyyy, hh:mm');
  });
  WRAP_KEYS.forEach(function (key) {
    sheet.getRange(r, col_(key) + 1).setWrap(true);
  });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
