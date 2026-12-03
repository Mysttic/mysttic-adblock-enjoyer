// Release check for the YouTube part, in a real browser. It emulates an ad blocker that takes the
// ads out of the player's data, the way blockers do, and checks that:
//
// - without the extension YouTube then holds the video back, otherwise the run proves nothing,
// - with the extension the video starts at once: opened in a new tab, after a click, and in a
//   playlist, which stays in place,
// - without a blocker the extension leaves the video and its ads alone.
//
// usage: node tools/youtube-check.js [--browser <exe>] [--profile <name>] [--ext <dir>] [<video> <video>]
//   --profile  browser profile inside the OS temp dir (default: youtube-check). A new name starts
//              as a first-time visitor.
//   --ext      extension folder to test (default: extension/). Point it at an unpacked build to
//              test exactly what ships.
//   video      two video ids or watch URLs. The first is opened in a new tab and in its mix
//              playlist, the second is clicked to and opened without a blocker. Default: two
//              well-known music videos.
//
// It needs no account. YouTube's cookie dialog, where it is shown, is declined in the profile.
'use strict';
const path = require('path');
const zlib = require('zlib');
const { launch, profileDir, sleep } = require('./lib/cdp');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_VIDEOS = ['dQw4w9WgXcQ', 'kJQP7kiw5Fk'];
const BROWSER_FLAGS = [
  '--lang=en-US',
  '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
  // Playback must not slow down while the window is behind other windows.
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
];

// The extension acts on waits from this length on.
const MIN_WAIT_MS = 3000;
// With the extension a video has to start within this time.
const FAST_MS = 5000;
// How long a video is watched at most. Without the extension that is long enough to see the
// wait, and without a blocker long enough for a reload, which would come at the start.
const LIMIT_MS = 30000;
const CONTROL_MS = 12000;
const QUIET_MS = 12000;

const PLAYER_REQUEST = /^https:\/\/www\.youtube\.com\/youtubei\/v1\/player\b/;
const STREAM_REQUEST = /^https:\/\/[^/]+\.googlevideo\.com\/videoplayback\b/;
// The extension marks the request of its reload in the referrer, as blockers do.
const RELOAD_MARK = '#reloadxhr';

const args = process.argv.slice(2);
const take = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args.splice(index, 2)[1] : undefined;
};
const browserPath = take('--browser');
const profile = profileDir(take('--profile') || 'youtube-check');
const extension = path.resolve(take('--ext') || path.join(ROOT, 'extension'));
const videoId = (value) => {
  if (/^[\w-]{11}$/.test(value)) return value;
  try {
    const id = new URL(value).searchParams.get('v');
    return /^[\w-]{11}$/.test(id || '') ? id : null;
  } catch {
    return null;
  }
};
const videos = (args.length ? args : DEFAULT_VIDEOS).map(videoId);
if (videos.length !== 2 || videos.some((id) => !id)) {
  console.error('usage: node tools/youtube-check.js [--browser <exe>] [--profile <name>] [--ext <dir>] [<video> <video>]');
  process.exit(2);
}
const [first, second] = videos;

// A stream reply is a list of parts, each a type, a size and a payload. These two integers take
// 1 to 5 bytes, and the leading bits of the first byte say how many. Returns [value, offset].
function partInt(bytes, at) {
  const lead = bytes[at];
  if (lead === undefined) return null;
  const size = lead < 128 ? 1 : lead < 192 ? 2 : lead < 224 ? 3 : lead < 240 ? 4 : 5;
  if (at + size > bytes.length) return null;
  let value = size === 5 ? 0 : lead & (0xff >> size);
  for (let i = 1, scale = size === 5 ? 1 : 2 ** (8 - size); i < size; i++, scale *= 256) {
    value += bytes[at + i] * scale;
  }
  return [value, at + size];
}

// The value of a numeric field of a protobuf message, or 0 when it has none.
function numericField(message, wanted) {
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let scale = 1; at < message.length; scale *= 128) {
      const byte = message[at++];
      value += (byte & 0x7f) * scale;
      if (byte < 128) return value;
    }
    return null;
  };
  while (at < message.length) {
    const key = varint();
    if (key === null) return 0;
    const wire = key % 8;
    if (wire === 0) {
      const value = varint();
      if (value === null) return 0;
      if (Math.floor(key / 8) === wanted) return value;
    } else if (wire === 2) {
      const length = varint();
      if (length === null) return 0;
      at += length;
    } else if (wire === 1 || wire === 5) {
      at += wire === 1 ? 8 : 4;
    } else {
      return 0;
    }
  }
  return 0;
}

// The wait in ms that a reply orders for the ads of a video while it holds no media, or 0.
// Parts 20 to 22 hold media. Part 35 sets the time to the next request (field 4), and part 57
// updates a context, with field 2 set to 4 when that is the ads of the video.
function orderedWait(bytes) {
  let wait = 0;
  let forAds = false;
  for (let at = 0; at < bytes.length;) {
    const type = partInt(bytes, at);
    const size = type && partInt(bytes, type[1]);
    if (!size || size[1] + size[0] > bytes.length) break;
    const payload = bytes.subarray(size[1], size[1] + size[0]);
    if (type[0] >= 20 && type[0] <= 22) return 0;
    if (type[0] === 35) wait = numericField(payload, 4);
    if (type[0] === 57 && numericField(payload, 2) === 4) forAds = true;
    at = size[1] + size[0];
  }
  return forAds ? wait : 0;
}

// Runs in the page at document start. Logs what the player's video element does, and with
// `blocker` takes the ad plan out of the player's data, the way ad blockers do.
function instrument(blocker) {
  if (window.top !== window || location.hostname !== 'www.youtube.com') return;
  const log = (window.__youtubeCheck = []);
  const adOnScreen = () => {
    const api = document.getElementById('movie_player');
    if (!api) return false;
    if (api.classList.contains('ad-showing')) return true;
    try {
      return api.getAdState() > -1;
    } catch {
      return false;
    }
  };
  for (const type of ['emptied', 'loadstart', 'playing']) {
    document.addEventListener(type, (event) => {
      const video = event.target;
      if (!(video instanceof HTMLVideoElement) || !video.closest('#movie_player') || log.length > 500) return;
      log.push({ t: performance.now(), type, ad: adOnScreen() });
    }, true);
  }
  if (!blocker) return;

  const prune = (value) => {
    try {
      for (const data of [value, value && value.playerResponse]) {
        if (!data || typeof data !== 'object' || !data.playabilityStatus) continue;
        delete data.adPlacements;
        delete data.adSlots;
        delete data.playerAds;
      }
    } catch {}
    return value;
  };
  let initial;
  Object.defineProperty(window, 'ytInitialPlayerResponse', {
    configurable: true,
    get: () => initial,
    set: (value) => {
      initial = prune(value);
    },
  });
  const parse = JSON.parse;
  JSON.parse = function (...rest) {
    return prune(parse.apply(this, rest));
  };
  const json = Response.prototype.json;
  Response.prototype.json = function (...rest) {
    return json.apply(this, rest).then(prune);
  };
}

// Runs in the page. When the video started to play after `from`, on the page's clock, or null.
// With `fresh`, only a start that follows a new load counts.
function startedAfter(from, fresh) {
  let events = (window.__youtubeCheck || []).filter((event) => event.t >= from);
  if (fresh) {
    const load = events.findIndex((event) => event.type !== 'playing');
    if (load < 0) return null;
    events = events.slice(load);
  }
  const start = events.find((event) => event.type === 'playing' && !event.ad);
  return start ? start.t : null;
}

// Runs in the page. Goes to another video the way a click on a link to it does. Returns the time
// on the page's clock, or null.
function clickTo(id) {
  const app = document.querySelector('ytd-app');
  if (!app || typeof app.fire !== 'function') return null;
  const at = performance.now();
  app.fire('yt-navigate', {
    endpoint: {
      commandMetadata: { webCommandMetadata: { url: '/watch?v=' + id, webPageType: 'WEB_PAGE_TYPE_WATCH', rootVe: 3832 } },
      watchEndpoint: { videoId: id },
    },
  });
  return at;
}

// Runs in the page. Whether an ad played after `from`, and the playlist the player knows.
function pageState(from) {
  const events = (window.__youtubeCheck || []).filter((event) => event.t >= from);
  let playlist = null;
  try {
    playlist = document.getElementById('movie_player').getPlaylistId();
  } catch {}
  return { adPlayed: events.some((event) => event.type === 'playing' && event.ad), playlist };
}

// Runs in the page. Finds YouTube's cookie dialog and, with `decline`, clicks its reject button.
function cookieDialog(decline) {
  const consentPage = location.hostname.startsWith('consent.');
  const root = consentPage ? document : document.querySelector('ytd-consent-bump-v2-lightbox');
  if (!root) return false;
  const label = (node) => `${node.getAttribute('aria-label') || ''} ${node.innerText || node.value || ''}`;
  const reject = [...root.querySelectorAll('button, [role="button"], input[type="submit"]')]
    .find((node) => node.getClientRects().length && /\breject\b|odrzu/i.test(label(node)));
  if (reject && decline) reject.click();
  return !!reject;
}

const evaluate = (tab, expression) =>
  Promise.race([
    tab.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }),
    sleep(8000).then(() => {
      throw new Error('timed out');
    }),
  ]).then((reply) => (reply.exceptionDetails ? null : reply.result.value), () => null);

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// The body of a request for the player's data. The player may send it compressed.
async function requestBody(tab, request, requestId) {
  if (typeof request.postData === 'string') {
    const body = parseJson(request.postData);
    if (body) return body;
  }
  let raw = null;
  const entries = (request.postDataEntries || []).filter((entry) => entry.bytes);
  if (entries.length) raw = Buffer.concat(entries.map((entry) => Buffer.from(entry.bytes, 'base64')));
  if (!raw) {
    const reply = await tab.send('Network.getRequestPostData', { requestId }).catch(() => null);
    if (!reply || typeof reply.postData !== 'string') return null;
    if (!reply.base64Encoded) {
      const body = parseJson(reply.postData);
      if (body) return body;
    }
    raw = Buffer.from(reply.postData, reply.base64Encoded ? 'base64' : 'latin1');
  }
  if (raw[0] === 0x1f && raw[1] === 0x8b) {
    try {
      raw = zlib.gunzipSync(raw);
    } catch {
      return null;
    }
  }
  return parseJson(raw.toString('utf8'));
}

// YouTube asks first-time visitors in some regions to choose about cookies, over the first
// video. The choice is made once, in the profile, before anything is measured: cookies are
// declined. YouTube keeps the choice in its SOCS cookie. Returns false when that did not work.
async function declineCookies(browser) {
  const tab = await browser.openTab();
  const decided = () => tab.send('Network.getCookies', { urls: ['https://www.youtube.com/'] })
    .then(({ cookies }) => cookies.some((cookie) => cookie.name === 'SOCS'), () => false);
  try {
    await tab.send('Network.enable');
    if (await decided()) return true;
    await tab.send('Page.navigate', { url: 'https://www.youtube.com/' });
    let shown = false;
    let clicked = 0;
    for (const start = Date.now(); Date.now() - start < 20000;) {
      await sleep(250);
      if (await decided()) return true;
      const click = Date.now() - clicked > 3000;
      if (await evaluate(tab, `(${cookieDialog})(${click})`)) {
        shown = true;
        if (click) clicked = Date.now();
      } else if (!shown && Date.now() - start > 10000) {
        // No dialog in this region.
        return true;
      }
    }
    return false;
  } finally {
    await tab.send('Page.close').catch(() => {});
  }
}

// Opens a tab that keeps track of what each step of a check sends and receives: the waits that
// YouTube orders, the reloads of a video and the extension's errors.
async function openView(browser, blocker) {
  const tab = await browser.openTab();
  const view = { tab, step: 0, waits: [], reloads: [], errors: [], pending: [] };
  const replies = new Map();
  browser.on((message) => {
    if (message.sessionId !== tab.sessionId) return;
    const p = message.params;
    const step = view.step;
    switch (message.method) {
      case 'Network.requestWillBeSent':
        if (PLAYER_REQUEST.test(p.request.url) && p.request.method === 'POST') {
          view.pending.push(requestBody(tab, p.request, p.requestId).then((body) => {
            const referer = String(body?.playbackContext?.contentPlaybackContext?.referer || '');
            if (body) view.reloads.push({ step, video: body.videoId, marked: referer.endsWith(RELOAD_MARK) });
          }));
        } else if (STREAM_REQUEST.test(p.request.url)) {
          replies.set(p.requestId, { step, bytes: 0 });
        }
        break;
      case 'Network.dataReceived':
        if (replies.has(p.requestId)) replies.get(p.requestId).bytes += p.dataLength;
        break;
      case 'Network.loadingFinished': {
        const reply = replies.get(p.requestId);
        replies.delete(p.requestId);
        // An order to wait is about 105 bytes long.
        if (!reply || reply.bytes >= 1024) break;
        view.pending.push(tab.send('Network.getResponseBody', { requestId: p.requestId }).then(({ body, base64Encoded }) => {
          const wait = orderedWait(Buffer.from(body, base64Encoded ? 'base64' : 'latin1'));
          if (wait) view.waits.push({ step: reply.step, wait });
        }));
        break;
      }
      case 'Network.loadingFailed':
        replies.delete(p.requestId);
        break;
      case 'Runtime.exceptionThrown': {
        const details = p.exceptionDetails;
        const where = details.url || details.stackTrace?.callFrames?.[0]?.url || '';
        const text = String(details.exception?.description || details.text).split('\n')[0];
        if (where.startsWith('chrome-extension://')) view.errors.push({ step, text });
        break;
      }
    }
  });
  await tab.send('Page.enable');
  await tab.send('Network.enable');
  await tab.send('Runtime.enable');
  await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${instrument})(${blocker})` });
  await tab.send('Page.bringToFront').catch(() => {});
  return view;
}

const closeView = (view) => view.tab.send('Page.close').catch(() => {});

// Waits until the video plays, at most `limit` ms. Returns the start on the page's clock, or null.
async function waitForStart(view, from, fresh, limit) {
  for (const start = Date.now(); Date.now() - start < limit;) {
    await sleep(250);
    const at = await evaluate(view.tab, `(${startedAfter})(${from}, ${fresh})`);
    if (typeof at === 'number') return at;
  }
  return null;
}

// What happened in a step. `start` counts from `from`, the step's start on the page's clock.
async function outcome(view, step, id, from, at) {
  while (view.pending.length) await Promise.all(view.pending.splice(0).map((work) => work.catch(() => {})));
  const page = (await evaluate(view.tab, `(${pageState})(${from})`)) || {};
  return {
    start: at === null ? null : at - from,
    wait: Math.max(0, ...view.waits.filter((entry) => entry.step === step).map((entry) => entry.wait)),
    reloads: view.reloads.filter((entry) => entry.step === step && entry.video === id && entry.marked).length,
    errors: view.errors.filter((entry) => entry.step === step).map((entry) => entry.text),
    adPlayed: !!page.adPlayed,
    playlist: page.playlist ?? null,
  };
}

// Opens a video in the tab and waits until it plays. With `stay`, it is watched for that long
// whether it plays or not. `after` is the time given to the page once the video plays.
async function openVideo(view, id, { limit = LIMIT_MS, stay = 0, after = 0, query = '' } = {}) {
  const step = ++view.step;
  await view.tab.send('Page.navigate', { url: `https://www.youtube.com/watch?v=${id}${query}` });
  if (stay) await sleep(stay);
  const at = stay ? await evaluate(view.tab, `(${startedAfter})(0, false)`) : await waitForStart(view, 0, false, limit);
  if (typeof at === 'number' && after) await sleep(after);
  return outcome(view, step, id, 0, typeof at === 'number' ? at : null);
}

// Goes from the video in the tab to another one, the way a click does, and waits until it plays.
async function clickVideo(view, id, limit = LIMIT_MS) {
  const step = ++view.step;
  const from = await evaluate(view.tab, `(${clickTo})(${JSON.stringify(id)})`);
  if (typeof from !== 'number') throw new Error('the page did not take the click to the next video');
  return outcome(view, step, id, from, await waitForStart(view, from, true, limit));
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
const times = (count) => (count === 1 ? 'once' : `${count} times`);
// `tested` counts the videos that YouTube held back and the extension started at once.
const tally = { pass: 0, fail: 0, skip: 0, tested: 0, controlBroken: false };

function report(status, what, details) {
  console.log(`  ${status.padEnd(4)}  ${what}  (${details})`);
}

// Without the extension the video has to wait for the ads that were taken out of it.
function checkHeld(what, result) {
  const started = result.start === null ? `not started after ${seconds(CONTROL_MS)}` : `started after ${seconds(result.start)}`;
  if (result.wait >= MIN_WAIT_MS && (result.start === null || result.start >= MIN_WAIT_MS)) {
    tally.pass++;
    report('pass', what, `YouTube ordered a wait of ${seconds(result.wait)}, ${started}`);
  } else {
    tally.controlBroken = true;
    report('FAIL', what, `expected a wait, ${started}`);
  }
}

// With the extension a video that YouTube holds back has to start at once.
function checkFast(what, result, problem = null) {
  const started = result.start === null ? `did not start within ${seconds(LIMIT_MS)}` : `started after ${seconds(result.start)}`;
  const details = `${started}, YouTube ordered ${seconds(result.wait)}, loaded again ${times(result.reloads)}`;
  let status = 'pass';
  let text = details;
  if (result.errors.length) [status, text] = ['FAIL', `the extension threw: ${result.errors[0]}`];
  else if (result.wait < MIN_WAIT_MS) [status, text] = ['skip', `${started}, not held back, nothing to test`];
  else if (result.start === null || result.start > FAST_MS) status = 'FAIL';
  else if (!result.reloads) [status, text] = ['skip', `${started} without a reload, nothing to test`];
  else if (problem) [status, text] = ['FAIL', `${details}, ${problem}`];
  tally[status === 'FAIL' ? 'fail' : status]++;
  if (status === 'pass') tally.tested++;
  report(status, what, text);
}

// Without a blocker the extension has to leave the video and its ads alone.
function checkUntouched(what, result) {
  const ads = result.adPlayed ? 'an ad played' : 'no ad played';
  let status = 'pass';
  let text = `not loaded again, ${ads}`;
  if (result.errors.length) [status, text] = ['FAIL', `the extension threw: ${result.errors[0]}`];
  else if (result.reloads) [status, text] = ['FAIL', `loaded again ${times(result.reloads)}, ${ads}`];
  else if (!result.adPlayed && result.wait < MIN_WAIT_MS) [status, text] = ['skip', `${ads}, YouTube planned none, nothing to test`];
  tally[status === 'FAIL' ? 'fail' : status]++;
  report(status, what, text);
}

async function main() {
  // Without the extension: the videos have to be held back, or the run proves nothing.
  let browser = await launch({ browser: browserPath, profile, args: BROWSER_FLAGS });
  try {
    console.log((await browser.send('Browser.getVersion')).product);
    if (!(await declineCookies(browser))) {
      console.log('\nINCONCLUSIVE: YouTube\'s cookie dialog could not be declined.');
      return 2;
    }
    console.log('\ncontrol: no extension, blocker emulated');
    const view = await openView(browser, true);
    checkHeld(`${first} in a new tab`, await openVideo(view, first, { limit: CONTROL_MS }));
    checkHeld(`click to ${second}`, await clickVideo(view, second, CONTROL_MS));
  } finally {
    await browser.close();
  }

  browser = await launch({ browser: browserPath, profile, extensions: [extension], args: BROWSER_FLAGS });
  try {
    console.log('\nextension, blocker emulated');
    let view = await openView(browser, true);
    checkFast(`${first} in a new tab`, await openVideo(view, first));
    checkFast(`click to ${second}`, await clickVideo(view, second));
    await closeView(view);

    view = await openView(browser, true);
    const list = `RD${first}`;
    const inList = await openVideo(view, first, { query: `&list=${list}`, after: 2000 });
    checkFast(`${first} in playlist ${list}`, inList, inList.playlist === list ? null : 'the playlist was lost');
    await closeView(view);

    console.log('\nextension, no blocker');
    view = await openView(browser, false);
    checkUntouched(`${second} in a new tab`, await openVideo(view, second, { stay: QUIET_MS }));
  } finally {
    await browser.close();
  }

  if (tally.fail) {
    console.log(`\nFAILED: ${tally.fail} check(s).`);
    return 1;
  }
  if (tally.controlBroken) {
    console.log('\nINCONCLUSIVE: without the extension YouTube did not hold the videos back, so this run proves nothing. Try other videos.');
    return 2;
  }
  if (!tally.tested) {
    console.log('\nINCONCLUSIVE: YouTube held back no video in the runs with the extension.');
    return 2;
  }
  console.log(`\nPASSED: ${tally.pass} check(s)${tally.skip ? `, ${tally.skip} skipped` : ''}.`);
  return 0;
}

main().then((code) => process.exit(code), (error) => {
  console.error('FATAL', error);
  process.exit(1);
});
