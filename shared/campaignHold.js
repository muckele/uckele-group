/**
 * True when pressing Request SIM again is all it takes to send a held campaign's emails again: its
 * deal changed since the owner last reviewed it, and nothing else holds it. `hold` is the server's
 * (pursueCimHold.js). The server approves on this, and the screen offers the button on it.
 */
export function requestSimClears(hold) {
  return hold?.length === 1 && hold[0] === 'review-out-of-date';
}
