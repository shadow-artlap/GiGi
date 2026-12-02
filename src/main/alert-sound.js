'use strict';

// Decides whether an extension alert may make a sound. Every profile runs its
// own copy of an extension, each with its own timers, so without one shared
// decision ten profiles ring ten times, spread over the minutes. Only the sound
// is limited: tags and banners always show.
//
//   new      — a problem that hasn't rung in the last 10 minutes rings at once.
//              The same number seen from another profile, or one that keeps
//              dropping and reconnecting, doesn't ring again.
//   reminder — at most one ring per 10 minutes for the whole app.
const WINDOW_MS = 10 * 60 * 1000;
const BURST_MS = 15 * 1000;   // several new problems at the same moment = one ring
const SLACK_MS = 5 * 1000;    // timers drift a little

module.exports = function createAlertSound() {
  let lastRing = -Infinity;
  const rungAt = new Map();   // problem key -> when it last rang

  return function allow({ kind, keys = [], silenced = false }, now = Date.now()) {
    if (silenced) return false; // don't record: the same problem may ring from an unmuted profile
    for (const [k, t] of rungAt) if (now - t >= WINDOW_MS) rungAt.delete(k);
    const fresh = keys.filter((k) => !rungAt.has(k));

    let ring;
    if (kind === 'new' && fresh.length) ring = now - lastRing >= BURST_MS;
    else if (now - lastRing >= WINDOW_MS - SLACK_MS) ring = true;
    else return false;

    keys.forEach((k) => rungAt.set(k, now)); // a burst was heard as one ring
    if (ring) lastRing = now;
    return ring;
  };
};
