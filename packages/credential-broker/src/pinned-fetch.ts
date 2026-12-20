import { Agent } from 'undici'
import type { PinnedAddress } from './ssrf.js'

/**
 * An undici Agent whose connector skips DNS entirely and always dials the given
 * address — so a fetch to `hostname` can't resolve to a different (rebound) IP
 * than the one `assertSafeUpstreamUrl` already checked.
 */
export function createPinnedDispatcher(hostname: string, pinned: PinnedAddress): Agent {
  return new Agent({
    connect: {
      lookup: (lookupHostname, _options, callback) => {
        if (lookupHostname !== hostname) {
          callback(new Error(`pinned dispatcher: unexpected lookup for ${lookupHostname}`), [])
          return
        }
        callback(null, [{ address: pinned.address, family: pinned.family }])
      },
    },
  })
}
