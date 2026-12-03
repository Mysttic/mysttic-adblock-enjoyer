// Starts YouTube videos without the wait that follows a removed ad break.
//
// YouTube plans the ads of a video on its servers. When a blocker has taken them out of the
// player's data, the video stream still behaves as if they were playing: its first reply holds
// no media, only an order to wait, often ten seconds or more. The player shows a spinner for
// that long.
//
// This script reads the first reply of the stream. When it is such an order and the player has
// no ads to show at the start, it tells the player to load the video again, and that one request
// goes out with the player parameters YouTube uses where no ad break is attached. The stream
// then starts at once.
//
// It runs in the page's own world at document_start, because the player, its requests and the
// stream cannot be reached from the isolated world. It never acts while the player's data plans
// ads for the start of the video or an ad is on screen, so on its own it removes none. It makes
// no requests of its own and keeps nothing.
//
// A blocker that retries on its own (uBlock Origin does) stays in charge of that: its retry is
// sent with these parameters instead of the ones it would try first. When a video that was
// loaded again is still held back, or comes back unplayable, this script pauses and the blocker
// carries on alone.
(() => {
  'use strict';

  // Player parameters that get a stream with no ad break attached.
  const PARAMS = 'eAFgAQ';
  // Added to the referrer inside the request. YouTube echoes it in the player's data, which
  // shows, to this script and to a blocker's retry, that a video has been loaded again.
  const MARK = '#reloadxhr';

  // A shorter wait is over before a reload would be.
  const MIN_WAIT_MS = 3000;
  // Time a blocker's own retry gets to start before the video is reloaded from here.
  const GRACE_MS = 400;
  // Retries for one video within this time belong to the same attempt.
  const ATTEMPT_MS = 30000;
  // How long the script stays out of the way after its parameters did not help.
  const PAUSE_MS = 600000;

  const STREAM = /^https:\/\/[^/]+\.googlevideo\.com\/videoplayback\b/;
  // A stream reply is a list of parts, each a type, a size and a payload.
  const MEDIA_PARTS = new Set([20, 21, 22]);
  // Payload field 4: time to wait before the next request, in ms.
  const NEXT_REQUEST_POLICY = 35;
  // Payload field 2: what the update is about, 4 for the ads of the video.
  const CONTEXT_UPDATE = 57;
  const ADS = 4;
  // An order to wait is about 105 bytes long.
  const SMALL_REPLY = 1024;

  // The part of the user agent a blocker's retry writes its marker into.
  const PLATFORM = /Mozilla\/5\.0 \([^)]+/;
  const realPlatform = (navigator.userAgent.match(PLATFORM) || [''])[0];

  let pausedUntil = 0;
  // The request that was last changed, the reload that was last started here, and the reload
  // whose request is still to come.
  let changed = { id: '', at: 0, tag: '', count: 0 };
  let reloaded = { id: '', at: 0 };
  let expected = { id: '', until: 0 };
  // Counts the requests of retries, the blocker's or this script's, that went out.
  let retries = 0;

  const now = () => performance.now();
  const paused = () => now() < pausedUntil;
  const pause = () => {
    pausedUntil = now() + PAUSE_MS;
  };

  // Nothing here may break the page: a failed step is dropped.
  const quiet = (step) => (...args) => {
    try {
      step(...args);
    } catch {}
  };

  const player = () => document.getElementById('movie_player');

  // The data the player holds about the current video, or null.
  const playerData = () => {
    try {
      return player().getPlayerResponse() || null;
    } catch {
      return null;
    }
  };

  const videoId = (data) => data?.videoDetails?.videoId || '';
  const status = (data) => data?.playabilityStatus?.status || '';
  const refused = (data) => !!status(data) && status(data) !== 'OK';
  const present = (list) => (Array.isArray(list) ? list.length > 0 : !!list);

  // True when the data plans ads for the start of the video. Ad breaks for later are not what
  // a wait at the start is about, and a blocker may leave them in.
  const startsWithAds = (data) => {
    const placements = Array.isArray(data.adPlacements) ? data.adPlacements : [];
    const kind = (item) => item?.adPlacementRenderer?.config?.adPlacementConfig?.kind;
    return present(data.adSlots) || placements.some((item) => kind(item) === 'AD_PLACEMENT_KIND_START');
  };

  // True while the player shows or loads an ad.
  const showsAd = (api) => api.getAdState?.() > -1 || !!api.classList?.contains('ad-showing');

  // True for data that came from a changed request: it carries the echoed mark.
  const marked = (data) => {
    const url = data.playbackTracking?.videostatsPlaybackUrl?.baseUrl;
    return typeof url === 'string' && url.includes(MARK.slice(1));
  };

  // True while the video element has nothing to play yet.
  const starved = () => {
    const video = document.querySelector('#movie_player video');
    return !video || (video.readyState === 0 && video.buffered.length === 0);
  };

  // The state in which a blocker's own retry starts: buffering with nothing loaded.
  const stuck = () => {
    try {
      const api = player();
      const stats = api.getStatsForNerds();
      const empty = stats.buffer_health_seconds === '0.00 s' && stats.resolution === '0x0';
      return empty && !!api.getPlayerStateObject().isBuffering;
    } catch {
      return false;
    }
  };

  // Integers between the parts of a reply take 1 to 5 bytes. The leading bits of the first
  // byte say how many. Returns [value, offset behind it], or null when the bytes end early.
  const partInt = (bytes, at) => {
    const first = bytes[at];
    if (first === undefined) return null;
    const size = first < 128 ? 1 : first < 192 ? 2 : first < 224 ? 3 : first < 240 ? 4 : 5;
    if (at + size > bytes.length) return null;
    let value = size === 5 ? 0 : first & (0xff >> size);
    let scale = size === 5 ? 1 : 1 << (8 - size);
    for (let i = 1; i < size; i++, scale *= 256) value += bytes[at + i] * scale;
    return [value, at + size];
  };

  // A protobuf varint, returned the same way.
  const varint = (bytes, at) => {
    let value = 0;
    for (let scale = 1; at < bytes.length; scale *= 128) {
      const byte = bytes[at++];
      value += (byte & 0x7f) * scale;
      if (byte < 128) return [value, at];
    }
    return null;
  };

  // The value of a numeric field of a protobuf message, or 0 when the message has none.
  const numericField = (message, wanted) => {
    for (let at = 0; at < message.length;) {
      const key = varint(message, at);
      if (!key) break;
      const wire = key[0] % 8;
      if (wire === 1 || wire === 5) {
        at = key[1] + (wire === 1 ? 8 : 4);
        continue;
      }
      const value = varint(message, key[1]);
      if (!value || (wire !== 0 && wire !== 2)) break;
      if (wire === 0 && key[0] >> 3 === wanted) return value[0];
      at = wire === 0 ? value[1] : value[1] + value[0];
    }
    return 0;
  };

  // The wait in ms that a reply orders for the ads of the video while it holds no media,
  // otherwise 0.
  const orderedWait = (bytes) => {
    let wait = 0;
    let forAds = false;
    for (let at = 0; at < bytes.length;) {
      const type = partInt(bytes, at);
      const size = type && partInt(bytes, type[1]);
      if (!size) break;
      if (MEDIA_PARTS.has(type[0])) return 0;
      const end = size[1] + size[0];
      if (end > bytes.length) break;
      const payload = bytes.subarray(size[1], end);
      if (type[0] === NEXT_REQUEST_POLICY) wait = numericField(payload, 4);
      if (type[0] === CONTEXT_UPDATE && numericField(payload, 2) === ADS) forAds = true;
      at = end;
    }
    return forAds ? wait : 0;
  };

  // A blocker's retry announces its method to the blocker's own hook with a marker in the
  // platform part of the user agent. Returns [marker, user agent without it], or null.
  const retryTag = (userAgent) => {
    const sent = (userAgent.match(PLATFORM) || [''])[0];
    if (!realPlatform || !sent.startsWith(realPlatform + '; ')) return null;
    return [sent.slice(realPlatform.length + 2), userAgent.replace(sent, realPlatform)];
  };

  // The request the player sends for the data of a video when it loads one by itself.
  const isPlayerRequest = (value) =>
    !!value && typeof value === 'object' && !!value.attestationRequest && !!value.playbackContext &&
    typeof value.videoId === 'string' && typeof value.context?.client?.userAgent === 'string';

  // Decides what such a request goes out as: unchanged, or as a copy that asks for a stream
  // without an ad break. Only retries are changed: a reload started here, or one that a blocker
  // started and marked. The marker is taken off, so the blocker's hook leaves the copy alone.
  const prepare = (request) => {
    if (location.pathname !== '/watch') return request;
    const at = now();
    const id = request.videoId;
    const client = request.context.client;
    const tagged = retryTag(client.userAgent);
    const own = expected.id === id && at < expected.until;
    if (!own && !tagged) return request;
    retries++;
    if (own) expected = { id: '', until: 0 };
    if (paused()) return request;

    const tag = tagged ? tagged[0] : '';
    if (changed.id === id && at - changed.at < ATTEMPT_MS) {
      // A second retry for one video is harmless when the blocker and this script both started
      // one. It means the parameters failed when the blocker has moved on to its next method,
      // when the video came back unplayable, or when the retries do not stop.
      const data = playerData();
      const movedOn = !!tag && !!changed.tag && tag !== changed.tag;
      if (movedOn || changed.count >= 3 || (videoId(data) === id && refused(data))) {
        pause();
        return request;
      }
      changed = { id, at: changed.at, tag: tag || changed.tag, count: changed.count + 1 };
    } else {
      changed = { id, at, tag, count: 1 };
    }

    const userAgent = tagged ? tagged[1] : client.userAgent;
    const playback = request.playbackContext.contentPlaybackContext || {};
    const from = String(playback.referer || '');
    const referer = from.endsWith(MARK) ? from : from + MARK;
    return {
      ...request,
      params: PARAMS,
      context: { ...request.context, client: { ...client, userAgent } },
      playbackContext: { ...request.playbackContext, contentPlaybackContext: { ...playback, referer } },
    };
  };

  // The player forgets its playlist when a video is loaded by id. The page still has it.
  const restorePlaylist = (api) => {
    if (!new URLSearchParams(location.search).has('list') || api.getPlaylistId?.() !== null) return;
    const manager = document.querySelector('yt-playlist-manager');
    const list = manager?.getPlaylistData?.();
    if (!list) return;
    manager.setPlaylistData?.(list);
    manager.setPlayerPlaybackControlData?.({ playlistPanelRenderer: list });
  };

  // Watches a reload that was started here until the video plays. A video that came back
  // unplayable is loaded once more, unchanged, unless a blocker's retry already did that.
  const follow = quiet((id, start, ticks) => {
    const api = player();
    const data = playerData();
    const current = videoId(data);
    if (!api || location.pathname !== '/watch' || (current && current !== id)) return;
    if (current === id && refused(data)) {
      const seen = retries;
      pause();
      setTimeout(quiet(() => {
        if (retries === seen && videoId(playerData()) === id) api.loadVideoById(id, start);
      }), 600);
      return;
    }
    const progress = api.getProgressState?.();
    if (progress && progress.current - start > 0.1) {
      restorePlaylist(api);
      return;
    }
    if (ticks < 60) setTimeout(follow, 250, id, start, ticks + 1);
  });

  // Loads the current video again, once per attempt. The request this causes is changed in
  // prepare().
  const reload = quiet((id) => {
    const api = player();
    const data = playerData();
    const at = now();
    if (paused() || videoId(data) !== id || status(data) !== 'OK' || !starved()) return;
    if (showsAd(api) || (reloaded.id === id && at - reloaded.at < ATTEMPT_MS)) return;
    // Where playback starts: the position YouTube resumes at, or the one in the address.
    const start = data.playerConfig?.playbackStartConfig?.startSeconds ||
      parseInt(new URLSearchParams(location.search).get('t'), 10) || 0;
    reloaded = { id, at };
    expected = { id, until: at + 5000 };
    api.loadVideoById(id, start);
    follow(id, start, 0);
  });

  // The stream holds the video back. `seen` is the number of retries when that was read.
  const onHeld = quiet((seen, tries) => {
    if (paused() || location.pathname !== '/watch') return;
    const data = playerData();
    if (!data) {
      // On a fresh page the player's interface can be a moment behind its first request.
      if (tries < 30) setTimeout(onHeld, 100, seen, tries + 1);
      return;
    }
    const id = videoId(data);
    // With ads planned for the start, the wait is the ad break itself.
    if (!id || startsWithAds(data)) return;
    // Held back although it was loaded again: the parameters do not help here.
    if (marked(data)) {
      pause();
      return;
    }
    // A blocker's own retry starts in this state, and at once. Its request is changed in
    // prepare(). Without one, the video is reloaded from here.
    setTimeout(() => {
      if (retries === seen) reload(id);
    }, stuck() ? GRACE_MS : 0);
  });

  // Reads the first bytes of a stream reply from a copy, so the player still gets all of it.
  const inspect = async (reply) => {
    if (!reply.ok || !reply.body || !starved()) return;
    const reader = reply.clone().body.getReader();
    const { value } = await reader.read();
    reader.cancel().catch(() => {});
    if (value && value.length < SMALL_REPLY && orderedWait(value) >= MIN_WAIT_MS) onHeld(retries, 0);
  };

  // A blocker's own hook on JSON.stringify has to get a request after it was changed here, so
  // this hook has to be the outer one. It is put back on top when the player asks for the
  // stream: every script that is injected at document start has run by then.
  let hook = null;
  let installs = 0;

  const install = () => {
    const own = new Proxy(JSON.stringify, {
      apply(target, self, args) {
        if (own === hook) {
          try {
            if (isPlayerRequest(args[0])) args = [prepare(args[0]), ...args.slice(1)];
          } catch {}
        }
        return Reflect.apply(target, self, args);
      },
    });
    hook = own;
    installs++;
    JSON.stringify = own;
  };

  const stayOutermost = () => {
    if (JSON.stringify !== hook && installs < 4) install();
  };

  install();

  window.fetch = new Proxy(window.fetch, {
    apply(target, self, args) {
      const reply = Reflect.apply(target, self, args);
      try {
        const input = args[0];
        const url = typeof input === 'string' ? input : String(input?.url || input?.href || '');
        if (STREAM.test(url) && !paused()) {
          stayOutermost();
          reply.then(inspect).catch(() => {});
        }
      } catch {}
      return reply;
    },
  });
})();
