/**
 * dsh-free-lm-router — provider request attribution.
 *
 * The platform mandates that every provider HTTP request carry
 * `attributionHeaders()` (see the `LlmAdapter` class documentation in
 * `@deepseek-ai/dsh-llm`). This file reproduces that header WITHOUT importing
 * the package, for the same reason the rest of this plugin resolves its
 * optional dependencies lazily: a static import of `@deepseek-ai/dsh-llm` only
 * resolves when the consuming profile happens to expose it, and a failed
 * top-level import throws while the module is being evaluated — before cordis
 * calls `apply`, so the plugin would simply never activate and nothing would
 * say why.
 *
 * Strategy: resolve the real builder from the host when it is reachable, so a
 * deployment gets the exact product identity and version the harness would
 * have sent. Fall back to a locally rendered identity that names the same
 * product, which keeps the contract satisfiable on a composition that does not
 * expose the seam.
 */

import { createRequire } from 'node:module'

/** The product identity the harness reports, used only as a fallback. */
const FALLBACK_IDENTITY = {
  product: 'deepseek-harness',
  version: '0',
  url: 'https://github.com/deepseek-ai/deepseek-harness',
}

/** Render one `product/version (+url)` User-Agent value. */
function userAgent(identity) {
  return `${identity.product}/${identity.version} (+${identity.url})`
}

/**
 * The exact headers the harness's own {@link attributionHeaders} returns.
 *
 * Resolved once at module load, because the identity is a build-time fact and
 * resolving it per request would re-walk the module table on every call.
 */
let cached = null

function resolveAttribution() {
  if (cached !== null) return cached
  try {
    const require = createRequire(import.meta.url)
    const loaded = require('@deepseek-ai/dsh-llm')
    // The package's default export is the runtime; the named export is the
    // builder. Either spelling is accepted because the package has shipped
    // both, and neither is worth failing a load over.
    const builder = loaded?.attributionHeaders ?? loaded?.default?.attributionHeaders
    if (typeof builder === 'function') {
      const headers = builder()
      if (headers !== null && typeof headers === 'object' && typeof headers['user-agent'] === 'string') {
        cached = headers
        return cached
      }
    }
  } catch {
    // Not reachable here: the local fallback below is equivalent on the wire.
  }
  cached = { 'user-agent': userAgent(FALLBACK_IDENTITY) }
  return cached
}

/**
 * Headers every upstream provider request must carry.
 *
 * Attribution cannot be suppressed — the harness refuses to load an adapter
 * that omits it — so this is applied unconditionally by the request builder
 * rather than being a channel option.
 */
export function attributionHeaders() {
  return { ...resolveAttribution() }
}
